import path from "path";
import fs from "fs";
import { createHash } from 'crypto';
import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import multer from 'multer';
import mammoth from 'mammoth';
import { pipeline, env } from '@xenova/transformers';
import dotenv from 'dotenv';
import axios from 'axios';
import { Document, Packer, Paragraph, TextRun, AlignmentType } from 'docx';
import bcrypt from 'bcryptjs';
import { generateDocument as _generateDoc } from './docgen.js';
import jwt from 'jsonwebtoken';
import QRCode from 'qrcode';
import os from 'os';
import { generateResponse } from './llm_engine.js';
import {
  COMMITTEES, COMMITTEE_CODES, VALID_EVENT_COMMITTEES, CATEGORY_TO_COMMITTEE, committeeLabel,
  COMMITTEE_EVENT_CATEGORIES, getCategoriesForCommittee
} from './committees.js';
import {
  isAdmin, isChairman, isSecretary, isCommittee, isYouth, isElevated,
  canReadBudget, canWriteBudget,
  canViewEventDetails, canMutateEvent, canAssignCommittee, eventScopeSql, eventNotice,
  getViewerCaps, serializeEvent,
  validateUserCommittee, validateEventCommittee,
} from './authz.js';

const require     = createRequire(import.meta.url);
const { buildRuntimeInjection } = require('./timestamp_util.cjs');
const _pdfParseMod = require('pdf-parse');
const pdfParse     = typeof _pdfParseMod === 'function' ? _pdfParseMod : _pdfParseMod.default;
const Database    = require('better-sqlite3');
const PDFDocument = require('pdfkit');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Environment configuration — load .env relative to this file so the server
// can be started from any working directory.
// ---------------------------------------------------------------------------
dotenv.config({ path: path.join(__dirname, '.env') });

const PORT         = parseInt(process.env.PORT)             || 3001;
const CORS_ORIGINS = process.env.CORS_ORIGINS               || 'http://localhost:5174';
const MAX_FILE_MB  = parseInt(process.env.MAX_FILE_SIZE_MB) || 10;
const MAX_FILES    = parseInt(process.env.MAX_FILES)         || 8;
const TOP_K        = parseInt(process.env.TOP_K)             || 5;
const VECTOR_DIR   = path.join(__dirname, process.env.VECTOR_STORE_DIR || 'data');
const PYTHON_SERVICE_URL = process.env.PYTHON_SERVICE_URL || 'http://localhost:8000';
const ROUTER_URL   = process.env.ROUTER_URL   || 'http://localhost:5000/route';
const CONTEXT_URL  = process.env.CONTEXT_URL  || 'http://localhost:5007/tools/context';
const LANGUAGE_URL = process.env.LANGUAGE_URL || 'http://localhost:5008/tools/language/correct';
let pythonToolsOnline = false;
// Supabase Storage — snapshot persistence across ephemeral Render restarts
const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const SUPABASE_BUCKET      = process.env.SUPABASE_BUCKET || 'db-snapshots';
const SNAPSHOT_KEEP        = 5;   // rolling window: keep 5 most recent snapshots
const SNAPSHOT_FILE_PREFIX = 'snapshot-'; // shared filename filter for both list calls
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Static reply cache — exact normalized-string matches skip RAG + LLM entirely.
// Lives in-process memory only; clears on restart (these are canned answers).
// Keyed by: lowercase, trimmed, punctuation stripped, whitespace collapsed.
// ---------------------------------------------------------------------------
const STATIC_REPLY_CACHE = [
    {
        answer: 'My jurisdiction is exclusively Barangay Concepcion Dos, Marikina City. All SK events I assist with are held within this area unless otherwise specified.',
        aliases: [
            'whats your jurisdiction',
            'what is your jurisdiction',
            'what is your area',
            'jurisdiction',
            'jurisdiction?',
            'where do you operate',
            'what area do you cover',
            'area of operation'
        ]
    },
    {
        answer: 'I am aSK Youth, an AI-powered assistant for the Sangguniang Kabataan of Barangay Concepcion Dos, Marikina City. I can help with SK events, programs, FAQs, and administrative assistance.',
        aliases: [
            'who are you',
            'what are you'
        ]
    },
    {
        answer: 'I can answer questions about SK programs and events, provide information on youth activities in Barangay Concepcion Dos, and assist with general SK administrative inquiries.',
        aliases: [
            'what can you do'
        ]
    }
];

function normalizeCacheKey(q) {
    return q.toLowerCase().trim().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// AI / Server log ring buffer (Part 3) — fixed-size in-memory circular log.
// Max 250 short entries. Total footprint ~50–80 KB at capacity. No disk writes.
// Exposed via GET /api/admin/ai-logs (admin/chairman only).
// ---------------------------------------------------------------------------
const LOG_RING_MAX = 250;
const AI_LOG_RING  = [];

function logAI(level, source, message) {
    const entry = { ts: new Date().toISOString(), level, source, message: String(message).slice(0, 300) };
    if (AI_LOG_RING.length >= LOG_RING_MAX) AI_LOG_RING.shift(); // drop oldest
    AI_LOG_RING.push(entry);
    // Preserve existing console output — ring buffer is additive, not a replacement.
    if (level === 'warn')  console.warn(`[${source}] ${message}`);
    else if (level === 'error') console.error(`[${source}] ${message}`);
    else                   console.log(`[${source}] ${message}`);
}

// =============================================================================
// CRITICAL: response_style.md dictates the AI persona, jurisdiction, and formatting.
// Location: response_styles/response_style.md (project root)
// =============================================================================

// Load the centralized response-style system prompt from the versioned template file.
// Only the content between <!-- SYSTEM_PROMPT_START --> and <!-- SYSTEM_PROMPT_END --> is extracted.
function loadSystemPrompt() {
    const localPath  = path.join(__dirname, 'response_style.md');
    const parentPath = path.join(__dirname, '..', 'response_styles', 'response_style.md');
    const promptPath = fs.existsSync(localPath) ? localPath : parentPath;
    const raw = fs.readFileSync(promptPath, 'utf8');
    const match = raw.match(/<!-- SYSTEM_PROMPT_START -->([\s\S]*?)<!-- SYSTEM_PROMPT_END -->/);
    if (match) return match[1].trim();
    // v3.2: full file is the system prompt when markers are absent
    return raw.trim();
}

function loadRewriterPrompt() {
    const localPath  = path.join(__dirname, 'response_style.md');
    const parentPath = path.join(__dirname, '..', 'response_styles', 'response_style.md');
    const promptPath = fs.existsSync(localPath) ? localPath : parentPath;
    const raw = fs.readFileSync(promptPath, 'utf8');
    const START_MARKER = 'Rewriter instruction:';
    const start = raw.indexOf(START_MARKER);
    if (start === -1) {
        return 'You are a professional assistant. Correct the grammar and tone of the input message.';
    }
    return raw.slice(start).trim();
}

// ---------------------------------------------------------------------------
// RAG: Text Chunking
// Splits extracted text into overlapping chunks on paragraph boundaries.
// Falls back to character-level windowing for single oversized paragraphs.
// ---------------------------------------------------------------------------
function chunkText(text, maxChars = 600, overlapChars = 100) {
    const paragraphs = text.split(/\n{2,}/).map(s => s.trim()).filter(Boolean);
    const chunks = [];
    let buf = '';

    for (const para of paragraphs) {
        if (buf.length > 0 && buf.length + 2 + para.length > maxChars) {
            chunks.push(buf.trim());
            // Carry an overlap window into the next chunk to preserve context continuity
            const overlapStart = Math.max(0, buf.length - overlapChars);
            buf = buf.slice(overlapStart).trim() + '\n\n' + para;
        } else {
            buf = buf ? buf + '\n\n' + para : para;
        }
        // Force-split any buffer that still exceeds maxChars (e.g. single huge paragraph)
        while (buf.length > maxChars) {
            chunks.push(buf.slice(0, maxChars).trim());
            buf = buf.slice(maxChars - overlapChars);
        }
    }
    if (buf.trim()) chunks.push(buf.trim());
    return chunks.filter(c => c.length > 0);
}

// ---------------------------------------------------------------------------
// RAG: Local embeddings via @xenova/transformers (fallback)
// Uses Xenova/all-MiniLM-L6-v2 (ONNX, ~22 MB, auto-downloaded on first use).
// The Python AI Layer is the PRIMARY embedding provider. Xenova is the silent
// fallback in case the Python service is unreachable.
// ---------------------------------------------------------------------------
let _embedder = null;
let _embedderPromise = null; // inflight lock — prevents N concurrent callers from each spawning a model instance
async function getEmbedder() {
    if (_embedder) return _embedder; // fast path: model already loaded
    if (!_embedderPromise) {
        // First caller: start loading. All subsequent callers await the same promise.
        console.log('[RAG] Initializing local embedding model (Xenova/all-MiniLM-L6-v2)...');
        env.cacheDir = path.join(__dirname, '..', '.cache', 'xenova');
        _embedderPromise = pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { quantized: true })
            .then(pipe => {
                _embedder = pipe;
                console.log('[RAG] Embedding model ready.');
                return pipe;
            });
    }
    return _embedderPromise; // concurrent callers await the same in-flight promise
}

// Xenova fallback — used only when Python service is unreachable
async function embedXenova(text) {
    const pipe = await getEmbedder();
    const result = await pipe(text, { pooling: 'mean', normalize: true });
    return Array.from(result.data);
}

// Primary embed — tries Python service first, falls back to Xenova
async function embed(text) {
    try {
        const res = await axios.post(`${PYTHON_SERVICE_URL}/embed`, { texts: [text] }, { timeout: 10000 });
        return res.data.embeddings[0];
    } catch (err) {
        console.warn('[RAG] Python embed unavailable, falling back to Xenova:', err.message);
        return embedXenova(text);
    }
}

function cosineSim(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
        dot += a[i] * b[i];
        na += a[i] * a[i];
        nb += b[i] * b[i];
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom === 0 ? 0 : dot / denom;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// RAG: Helper — stable SHA-256 hash of a chunk for dedup + embedding cache
// ---------------------------------------------------------------------------
function computeHash(text) {
    return createHash('sha256').update(text).digest('hex');
}

// ---------------------------------------------------------------------------
// RAG: Batch embed — tries Python service first (single call for all texts),
// then falls back to Xenova one-at-a-time if Python is unreachable.
// ---------------------------------------------------------------------------
// batchSize=2: controls how many Xenova fallback embeds run per slice.
// The Python path is unaffected (sends all texts in one HTTP call).
// Keep this low on free-tier deployments to limit peak RAM at boot time.
async function embedBatch(texts, batchSize = 2) {
    // Try Python batch embedding first (much faster — single HTTP call)
    try {
        const res = await axios.post(`${PYTHON_SERVICE_URL}/embed`, { texts }, { timeout: 30000 });
        console.log(`[RAG] Python batch embed: ${texts.length} text(s) embedded successfully.`);
        return res.data.embeddings;
    } catch (err) {
        console.warn('[RAG] Python batch embed unavailable, falling back to Xenova:', err.message);
    }
    // Xenova fallback — sequential within each slice to cap peak memory on free tier.
    // Promise.all was replaced with a for-loop so at most `batchSize` model calls are
    // in-flight simultaneously (and with the singleton fix, only one model is loaded).
    const results = [];
    for (let i = 0; i < texts.length; i += batchSize) {
        const slice = texts.slice(i, i + batchSize);
        for (const t of slice) {
            results.push(await embedXenova(t));
        }
    }
    return results;
}

// ---------------------------------------------------------------------------
// Supabase Storage — Snapshot helpers
// ---------------------------------------------------------------------------

/**
 * restoreFromSupabase — called at boot (via top-level await) BEFORE the DB is opened.
 * Downloads the most recent snapshot from Supabase Storage to DB_PATH if the local
 * file is missing or empty. Silently no-ops when Supabase is not configured.
 */
async function restoreFromSupabase() {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
        console.log('[Snapshot] Supabase not configured — skipping restore (running without persistence).');
        return;
    }

    const dbPath = path.join(__dirname, 'data', 'events.db');

    console.log(`[Snapshot] Listing bucket: "${SUPABASE_BUCKET}" with prefix: "" (root level)`);
    try {
        // List snapshots, sorted descending by name (ISO timestamp = lexicographic = chronological)
        // prefix: '' lists the bucket ROOT. Supabase interprets prefix as a folder path, not a
        // filename filter — 'snapshot-' would look for a subfolder called 'snapshot-', which
        // does not exist. Client-side .filter() handles the name filtering instead.
        const listRes = await axios.post(
            `${SUPABASE_URL}/storage/v1/object/list/${SUPABASE_BUCKET}`,
            { prefix: '', limit: 100, sortBy: { column: 'name', order: 'desc' } },
            { headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 }
        );

        // Distinguish a Supabase API error (object response) from a genuinely empty bucket (array).
        // Previously both were silently treated as 'empty', hiding auth/bucket-name errors.
        if (!Array.isArray(listRes.data)) {
            console.error(`[Snapshot] ⚠ List call returned unexpected non-array response: ${JSON.stringify(listRes.data)}`);
            console.error('[Snapshot] ⚠ This is a Supabase API error, not an empty bucket — skipping restore.');
            return;
        }

        const files = listRes.data.filter(f => f.name && f.name.startsWith(SNAPSHOT_FILE_PREFIX));
        console.log(`[Snapshot] List response: ${listRes.data.length} total object(s), ${files.length} snapshot(s) found.`);

        if (files.length === 0) {
            console.log('[Snapshot] No snapshots found in bucket — starting fresh (expected on first boot).');
            return;
        }

        const latest = files[0].name;
        console.log(`[Snapshot] Downloading ${latest}...`);
        const dlRes = await axios.get(
            `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${latest}`,
            { headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` }, responseType: 'arraybuffer', timeout: 30000 }
        );

        if (!fs.existsSync(path.dirname(dbPath))) fs.mkdirSync(path.dirname(dbPath), { recursive: true });

        // Write to a temp file first, then validate before promoting to DB_PATH
        const tmpPath = dbPath + '.download';
        fs.writeFileSync(tmpPath, Buffer.from(dlRes.data));

        // Validate: open with better-sqlite3 and probe — reject corrupt/incomplete downloads
        let valid = false;
        try {
            const testDb = new Database(tmpPath, { readonly: true });
            testDb.prepare('SELECT COUNT(*) FROM sqlite_master').get();
            testDb.close();
            valid = true;
        } catch (valErr) {
            console.error(`[Snapshot] ⚠ Downloaded snapshot FAILED validation: ${valErr.message}`);
            console.error('[Snapshot] ⚠ Refusing to overwrite local DB with corrupt download — using local state.');
            try { fs.unlinkSync(tmpPath); } catch (_) {}
        }

        if (valid) {
            // Remove any stale WAL/SHM files from a prior session (they belong to the old DB, not the snapshot)
            try { fs.unlinkSync(dbPath + '-wal'); } catch (_) {}
            try { fs.unlinkSync(dbPath + '-shm'); } catch (_) {}
            fs.renameSync(tmpPath, dbPath);
            logAI('info', 'Snapshot', `Restore complete — ${dlRes.data.byteLength} bytes written and validated. Migrations will run next.`);
        }
    } catch (err) {
        console.error('[Snapshot] Restore failed:', err.message, '— proceeding with local database or empty state.');
    }
}

/**
 * uploadSnapshotBuffer — shared upload primitive used by pushSnapshotToSupabase
 * and the admin restore-backup endpoint.  Uploads `buffer` to the bucket under
 * `${filenamePrefix}${timestamp}.db` and returns the resulting filename.
 * Throws on network/auth failure so callers can handle it.
 */
async function uploadSnapshotBuffer(filenamePrefix, buffer) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename  = `${filenamePrefix}${timestamp}.db`;
    await axios.post(
        `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${filename}`,
        buffer,
        {
            headers: {
                Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
                'Content-Type': 'application/octet-stream',
                'x-upsert': 'true'
            },
            timeout: 30000,
            maxBodyLength: Infinity
        }
    );
    logAI('info', 'Snapshot', `Uploaded ${filename} (${buffer.length} bytes) to Supabase.`);
    return filename;
}

/**
 * listBucketSnapshots — returns all root-level objects in the Supabase bucket,
 * sorted newest-first.  Used by restoreFromSupabase, pushSnapshotToSupabase
 * cleanup, and the admin /api/admin/backups endpoint.
 * Returns an empty array if Supabase is unreachable or returns a non-array.
 */
async function listBucketSnapshots() {
    const listRes = await axios.post(
        `${SUPABASE_URL}/storage/v1/object/list/${SUPABASE_BUCKET}`,
        { prefix: '', limit: 200, sortBy: { column: 'name', order: 'desc' } },
        { headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' }, timeout: 15000 }
    );
    if (!Array.isArray(listRes.data)) {
        console.error(`[Snapshot] listBucketSnapshots: unexpected response: ${JSON.stringify(listRes.data)}`);
        return [];
    }
    return listRes.data; // all root-level objects, newest-first
}

/**
 * readCheckpointedDbBuffer — flushes any pending SQLite WAL frames into the
 * main .db file before reading bytes for a Supabase Storage snapshot.
 */
function readCheckpointedDbBuffer(targetPath = path.join(__dirname, 'data', 'events.db')) {
    try {
        if (typeof db !== 'undefined' && db?.open) {
            db.pragma('wal_checkpoint(TRUNCATE)');
        }
    } catch (cpErr) {
        console.warn('[Snapshot] WAL checkpoint skipped:', cpErr.message);
    }
    return fs.readFileSync(targetPath);
}

/**
 * pushSnapshotToSupabase — uploads current events.db to Supabase Storage.
 * Keeps the SNAPSHOT_KEEP most recent SNAPSHOT_FILE_PREFIX files; safety
 * snapshots (pre-restore-safety-*) are intentionally excluded from cleanup.
 * Called via scheduleSnapshot() which debounces concurrent writes.
 */
async function pushSnapshotToSupabase() {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;
    const dbPath = path.join(__dirname, 'data', 'events.db');
    if (!fs.existsSync(dbPath)) return;

    try {
        const fileBuffer = readCheckpointedDbBuffer(dbPath);
        await uploadSnapshotBuffer(SNAPSHOT_FILE_PREFIX, fileBuffer);

        // Rolling cleanup: prune routine snapshots beyond SNAPSHOT_KEEP newest.
        // Safety snapshots (pre-restore-safety-*) are excluded — never auto-pruned.
        const all = await listBucketSnapshots();
        const routineOnly = all.filter(f => f.name && f.name.startsWith(SNAPSHOT_FILE_PREFIX));
        const toDelete = routineOnly.slice(SNAPSHOT_KEEP).map(f => f.name);
        if (toDelete.length > 0) {
            await axios.delete(
                `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}`,
                { headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': 'application/json' }, data: { prefixes: toDelete }, timeout: 10000 }
            );
            console.log(`[Snapshot] Pruned ${toDelete.length} old routine snapshot(s).`);
        }
    } catch (err) {
        console.error('[Snapshot] Push failed (non-fatal):', err.message);
    }
}

/** scheduleSnapshot — debounced: collapses a burst of writes into one upload 3s later. */
let _snapshotTimer = null;
function scheduleSnapshot() {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;
    if (_snapshotTimer) clearTimeout(_snapshotTimer);
    _snapshotTimer = setTimeout(() => {
        _snapshotTimer = null;
        pushSnapshotToSupabase().catch(e => console.error('[Snapshot] Scheduled push error:', e.message));
    }, 3000); // 3s debounce — short enough to beat most deploys
}

// ---------------------------------------------------------------------------
// RAG: Persistent HNSW Vector Store
//
// Uses hnswlib-node for fast approximate nearest-neighbour search with
// on-disk snapshots (hnsw.index + hnsw-meta.json inside VECTOR_DIR).
// If hnswlib-node is unavailable on this platform (e.g. native build failure),
// the store automatically falls back to brute-force cosine similarity with
// the same public API so nothing else needs to change.
//
// Embedding deduplication: every chunk is hashed (SHA-256). Before embedding,
// the hash is checked against the SQLite chunk_embeddings table. If found,
// the stored vector is reused — no re-computation on repeated uploads.
// ---------------------------------------------------------------------------
let HierarchicalNSW = null;
try {
    HierarchicalNSW = require('hnswlib-node').HierarchicalNSW;
    console.log('[VectorStore] hnswlib-node loaded (HNSW mode).');
} catch (e) {
    console.warn('[VectorStore] hnswlib-node unavailable, brute-force cosine fallback active:', e.message);
}

class HNSWVectorStore {
    constructor(dataDir, dim = 384, maxElements = 100000) {
        this.dataDir     = dataDir;
        this.dim         = dim;
        this.maxElements = maxElements;
        this.indexPath   = path.join(dataDir, 'hnsw.index');
        this.metaPath    = path.join(dataDir, 'hnsw-meta.json');
        this.index       = null;        // HierarchicalNSW instance or null
        this.metadata    = new Map();   // id → { text, documentName, chunkIdx, hash }
        this.hashToId    = new Map();   // hash → id  (dedup)
        this.bruteVecs   = new Map();   // id → number[]  (fallback only)
        this.nextId      = 0;
        this.hnswOk      = false;
    }

    async init() {
        if (!fs.existsSync(this.dataDir)) fs.mkdirSync(this.dataDir, { recursive: true });

        if (HierarchicalNSW) {
            try {
                this.index = new HierarchicalNSW('cosine', this.dim);
                if (fs.existsSync(this.indexPath) && fs.existsSync(this.metaPath)) {
                    this.index.readIndex(this.indexPath, true);
                    const saved      = JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
                    this.metadata    = new Map(saved.chunks);
                    this.hashToId    = new Map(saved.hashToId);
                    this.nextId      = saved.nextId || 0;
                    console.log(`[VectorStore] Loaded ${this.metadata.size} chunk(s) from disk (HNSW).`);
                } else {
                    this.index.initIndex(this.maxElements);
                    console.log('[VectorStore] New HNSW index initialised.');
                }
                this.hnswOk = true;
            } catch (e) {
                console.error('[VectorStore] HNSW init error, switching to brute-force:', e.message);
                this.index  = null;
                this.hnswOk = false;
            }
        }

        if (!this.hnswOk && fs.existsSync(this.metaPath)) {
            try {
                const saved   = JSON.parse(fs.readFileSync(this.metaPath, 'utf8'));
                this.metadata = new Map(saved.chunks);
                this.hashToId = new Map(saved.hashToId);
                this.nextId   = saved.nextId || 0;
                console.log(`[VectorStore] Brute-force fallback: restored ${this.metadata.size} chunk metadata(s).`);
            } catch (_) {}
        }
    }

    hasChunks() { return this.metadata.size > 0; }

    async addChunks(chunks) {
        // Filter out chunks already in the index using hash dedup
        const toProcess = chunks
            .map(c => ({ ...c, hash: computeHash(c.text) }))
            .filter(c => !this.hashToId.has(c.hash));

        if (toProcess.length === 0) {
            console.log('[VectorStore] All chunks already indexed — full cache hit.');
            return;
        }
        console.log(`[VectorStore] Embedding ${toProcess.length} new chunk(s)...`);

        // Check SQLite embedding cache for stored vectors
        const cachedVecs = new Map();
        const uncached   = [];
        for (const chunk of toProcess) {
            const row = db.prepare('SELECT vector FROM chunk_embeddings WHERE hash = ?').get(chunk.hash);
            if (row) {
                const buf = row.vector;
                cachedVecs.set(chunk.hash,
                    Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)));
            } else {
                uncached.push(chunk);
            }
        }

        // Embed uncached chunks and persist them
        if (uncached.length > 0) {
            const texts = uncached.map(c => c.text);
            const vecs  = await embedBatch(texts);
            const ins   = db.prepare('INSERT OR IGNORE INTO chunk_embeddings (hash, vector) VALUES (?, ?)');
            db.transaction(rows => { for (const r of rows) ins.run(r.hash, r.vec); })(
                uncached.map((c, i) => ({ hash: c.hash, vec: Buffer.from(Float32Array.from(vecs[i]).buffer) }))
            );
            uncached.forEach((c, i) => cachedVecs.set(c.hash, vecs[i]));
        }

        // Add all new chunks to the index
        for (const chunk of toProcess) {
            const vec = cachedVecs.get(chunk.hash);
            const id  = this.nextId++;
            if (this.hnswOk && this.index) {
                try { this.index.addPoint(vec, id); }
                catch (e) { console.error(`[VectorStore] addPoint failed id=${id}:`, e.message); continue; }
            } else {
                this.bruteVecs.set(id, vec);
            }
            this.metadata.set(id, {
                text:           chunk.text,
                documentName:   chunk.documentName,
                chunkIdx:       chunk.chunkIdx,
                hash:           chunk.hash,
                conversationId: chunk.conversationId || null
            });
            this.hashToId.set(chunk.hash, id);
        }

        // Non-blocking snapshot
        setImmediate(() => this._save().catch(e => console.error('[VectorStore] Save error:', e.message)));
    }

    async search(queryVec, k = TOP_K) {
        if (this.metadata.size === 0) return [];

        if (this.hnswOk && this.index) {
            const count = Math.min(k, this.index.getCurrentCount());
            if (count === 0) return [];
            const result = this.index.searchKnn(queryVec, count);
            return result.neighbors
                .map((id, i) => {
                    const meta = this.metadata.get(id);
                    if (!meta) return null;
                    // HNSW cosine space: distance = 1 − similarity
                    return { ...meta, score: 1 - result.distances[i] };
                })
                .filter(Boolean)
                .sort((a, b) => b.score - a.score);
        }

        // Brute-force fallback
        return Array.from(this.metadata.entries())
            .map(([id, meta]) => {
                const vec = this.bruteVecs.get(id);
                if (!vec) return null;
                return { ...meta, score: cosineSim(queryVec, vec) };
            })
            .filter(Boolean)
            .sort((a, b) => b.score - a.score)
            .slice(0, k);
    }

    async _save() {
        const payload = {
            nextId:   this.nextId,
            chunks:   [...this.metadata.entries()],
            hashToId: [...this.hashToId.entries()]
        };
        fs.writeFileSync(this.metaPath, JSON.stringify(payload));
        if (this.hnswOk && this.index) this.index.writeIndex(this.indexPath);
        console.log(`[VectorStore] Snapshot saved (${this.metadata.size} chunk(s)).`);
    }
}

const vectorStore = new HNSWVectorStore(VECTOR_DIR);

// Generation lock removed - Cloud AI supports native concurrency

const systemPrompt = loadSystemPrompt();
const rewriterPrompt = loadRewriterPrompt();
console.log('[aSK Youth] System prompt loaded from response_style.md');

const app = express();

// Cloudflare Tunnel / reverse proxy sends X-Forwarded-For. Without trust proxy,
// express-rate-limit throws ValidationError ERR_ERL_UNEXPECTED_X_FORWARDED_FOR and /api dies.
if (process.env.TRUST_PROXY !== 'false' && process.env.TRUST_PROXY !== '0') {
    const hops = parseInt(process.env.TRUST_PROXY_HOPS || '1', 10);
    app.set('trust proxy', Number.isFinite(hops) && hops > 0 ? hops : 1);
}

// Rate-limit all /api routes: 60 requests per minute per IP
// Cloudflare may send standard Forwarded header; express-rate-limit treats that as validation error unless disabled or keyGenerator handles it — see ERR_ERL_FORWARDED_HEADER.
const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests — please slow down.' },
    validate: { forwardedHeader: false },
    skip: (req) => req.method === 'OPTIONS'
});
app.use('/api', apiLimiter);

// Health/readiness: reflect Origin so UI on any domain (custom domains, previews)
// can ping without adding each hostname to CORS_ORIGINS. Chat/uploads stay restricted below.
const healthCors = cors({
    origin: true,
    methods: ['GET', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
});
app.get('/', healthCors, (_req, res) => {
    res.json({
        service: 'aSKYouth Central API Backend',
        status: 'online',
        health: '/health',
        timestamp: new Date().toISOString()
    });
});
app.get('/health', healthCors, (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});
app.get('/api/health', healthCors, (_req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});
app.get('/ready', healthCors, (_req, res) => {
    res.json({ ready: true, message: 'Cloud AI Fallback Engine ready.' });
});

// CORS — restricted to origins listed in CORS_ORIGINS env variable
app.use(cors({
    origin: CORS_ORIGINS.split(',').map(o => o.trim()),
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Actor', 'X-Role']
}));
app.use(express.json({ limit: '2mb' }));

// Allowed MIME types and file extensions for uploads
const ALLOWED_MIME = new Set([
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain', 'text/markdown', 'text/csv', 'application/octet-stream',
    'image/jpeg', 'image/png', 'image/tiff', 'image/webp'
]);
const ALLOWED_EXT = new Set(['.pdf', '.docx', '.txt', '.md', '.markdown', '.csv',
    '.jpg', '.jpeg', '.png', '.tiff', '.tif', '.webp']);

// Multer: memory storage, strict file-type filter, per-file size cap, max-files cap
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: MAX_FILES },
    fileFilter: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ALLOWED_MIME.has(file.mimetype) || ALLOWED_EXT.has(ext)) {
            cb(null, true);
        } else {
            cb(new Error(`File type not allowed: ${file.mimetype} (${ext || 'no extension'})`));
        }
    }
});

// ---------------------------------------------------------------------------
// In-memory conversation store  (keyed by conversation id)
// Shape: { id: string, title: string, pinned: boolean, createdAt: number }
// The frontend is the source of truth for message history (localStorage);
// this store tracks only the metadata that the management endpoints need.
// ---------------------------------------------------------------------------
const conversations = new Map();

// ---------------------------------------------------------------------------
// Thread-scoped document store  (keyed by conversation id)
// Stores the full extracted text of every document uploaded in a thread so
// that subsequent messages can re-inject it into the RAG context regardless
// of cosine similarity. Scoped to thread lifetime — data is discarded when
// the conversation is deleted.
// Shape: Map<conversationId, Array<{ documentName: string, documentText: string }>>
// ---------------------------------------------------------------------------
const threadDocuments = new Map();

// ---------------------------------------------------------------------------
// SQLite Events Database
// ---------------------------------------------------------------------------
const DB_PATH = path.join(__dirname, 'data', 'events.db');
if (!fs.existsSync(path.join(__dirname, 'data'))) fs.mkdirSync(path.join(__dirname, 'data'));

// Restore-on-boot: runs before opening the DB so the restored file is what we open.
// Top-level await works because server.js is an ES module (import at line 1).
await restoreFromSupabase();

const db = new Database(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    title       TEXT NOT NULL,
    description TEXT,
    category    TEXT,
    date        TEXT,
    location    TEXT,
    organizer   TEXT,
    status      TEXT DEFAULT 'upcoming',
    requirements TEXT,
    contact     TEXT
  )
`);

// --- Schema migration: add new columns if they don't exist yet ---
const migrationColumns = [
    { name: 'time',            sql: 'ALTER TABLE events ADD COLUMN time TEXT DEFAULT \'\''},
    { name: 'attendees',       sql: 'ALTER TABLE events ADD COLUMN attendees INTEGER DEFAULT 0'},
    { name: 'male_count',      sql: 'ALTER TABLE events ADD COLUMN male_count INTEGER DEFAULT 0'},
    { name: 'female_count',    sql: 'ALTER TABLE events ADD COLUMN female_count INTEGER DEFAULT 0'},
    { name: 'staff_count',     sql: 'ALTER TABLE events ADD COLUMN staff_count INTEGER'},
    { name: 'budget_allotted', sql: 'ALTER TABLE events ADD COLUMN budget_allotted REAL DEFAULT 0'},
];
for (const col of migrationColumns) {
    try { db.exec(col.sql); console.log(`[DB Migration] Added column: ${col.name}`); }
    catch (_) { /* column already exists — safe to ignore */ }
}

try {
  const archiveQuery = "UPDATE events SET status = 'completed' WHERE status != 'completed' AND (title LIKE '%Batang Con Dos%' OR title LIKE '%Turnover of Sports%' OR title LIKE '%Gabi ng Kabataan%' OR title LIKE '%Edu-Aksyon%' OR title LIKE '%SKcentives%' OR title LIKE '%Youth Scholarship%' OR title LIKE '%BasketBottle%' OR title LIKE '%Youth Fun Run%')";
  const info = db.prepare(archiveQuery).run();
  if (info.changes > 0) {
    console.log(`Auto-completed ${info.changes} ABYIP events on startup.`);
  }
} catch (error) {
  console.error('Failed to auto-complete ABYIP events:', error);
}

// Embedding cache — stores SHA-256(chunk_text) → Float32Array BLOB
// so the same text is never re-embedded across server restarts.
db.exec(`
  CREATE TABLE IF NOT EXISTS chunk_embeddings (
    hash       TEXT PRIMARY KEY,
    vector     BLOB NOT NULL,
    created_at INTEGER DEFAULT (strftime('%s','now'))
  )
`);

// Seed sample SK events once (if database is empty or sparse)
const eventCount = db.prepare('SELECT COUNT(*) as c FROM events').get();
if (eventCount.c < 5) {
  const insert = db.prepare(`
    INSERT INTO events (title, description, category, date, time, location, organizer, status, requirements, contact, attendees, male_count, female_count, staff_count, budget_allotted)
    VALUES (@title, @description, @category, @date, @time, @location, @organizer, @status, @requirements, @contact, @attendees, @male_count, @female_count, @staff_count, @budget_allotted)
  `);
  const seedEvents = [
    { title: 'SK Sports Fest 2025', description: 'Annual inter-barangay sports competition featuring basketball, volleyball, and badminton.', category: 'sports', date: '2025-07-15', time: '08:00', location: 'Barangay Concepcion Dos Multi-Purpose Court', organizer: 'SK Concepcion Dos', status: 'completed', requirements: 'Valid ID, Residency proof', contact: 'SK Secretariat', attendees: 450, male_count: 240, female_count: 210, staff_count: 25, budget_allotted: 45000 },
    { title: 'Youth Leadership Seminar', description: 'Seminar on youth leadership, governance, and civic engagement.', category: 'seminar', date: '2025-08-20', time: '09:00', location: 'Barangay Hall Function Room', organizer: 'SK Chairperson', status: 'completed', requirements: 'School ID', contact: 'SK Office', attendees: 120, male_count: 55, female_count: 65, staff_count: 8, budget_allotted: 15000 },
    { title: 'Linggo ng Kabataan 2025', description: 'Week-long celebration with various youth-led activities and cultural shows.', category: 'general', date: '2025-08-12', time: '07:00', location: 'Barangay Plaza', organizer: 'SK Council', status: 'completed', requirements: 'None', contact: 'SK Council', attendees: 850, male_count: 400, female_count: 450, staff_count: 30, budget_allotted: 120000 },
    { title: 'School Supply Assistance', description: 'Distribution of school kits to indigent youth residents.', category: 'scholarship', date: '2025-06-05', time: '10:00', location: 'Barangay Hall', organizer: 'SK Education Committee', status: 'completed', requirements: 'Enrollment slip', contact: 'SK Secretariat', attendees: 320, male_count: 150, female_count: 170, staff_count: 12, budget_allotted: 50000 },
    { title: 'Community Clean-Up Drive', description: 'Environmental awareness and clean-up drive.', category: 'community', date: '2025-11-08', time: '06:00', location: 'Barangay Streets', organizer: 'SK Environment Committee', status: 'completed', requirements: 'Volunteers', contact: 'SK Environment Head', attendees: 85, male_count: 40, female_count: 45, staff_count: 5, budget_allotted: 5000 },
    { title: 'Mobile Legends Tournament', description: 'E-sports competition for barangay youth gamers.', category: 'sports', date: '2026-03-15', time: '13:00', location: 'Barangay Hall', organizer: 'SK Sports Committee', status: 'upcoming', requirements: 'Team registration', contact: 'SK Sports Head', attendees: 0, male_count: 0, female_count: 0, staff_count: 0, budget_allotted: 15000 },
    { title: 'Health & Wellness Mission', description: 'Free medical checkup and vitamins for youth residents.', category: 'health', date: '2026-04-20', time: '08:00', location: 'Barangay Health Center', organizer: 'SK Health Committee', status: 'upcoming', requirements: 'None', contact: 'SK Health Head', attendees: 0, male_count: 0, female_count: 0, staff_count: 0, budget_allotted: 25000 },
  ];
  const insertMany = db.transaction((rows) => { for (const row of rows) insert.run(row); });
  insertMany(seedEvents);
  console.log('[aSK Youth] Sparse DB detected. Seeded with', seedEvents.length, 'realistic records.');
}
console.log('[aSK Youth] Events DB ready at', DB_PATH);

// --- Phase 6-E Tables & Infrastructure ---
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    username      TEXT UNIQUE NOT NULL,
    full_name     TEXT NOT NULL,
    role          TEXT NOT NULL CHECK(role IN ('admin','chairman','secretary','committee','officer','youth')),
    committee     TEXT DEFAULT NULL CHECK(committee IS NULL OR committee IN ('health','education','economic','social','peacebuilding','governance','citizenship','environment','global','agriculture')),
    password_hash TEXT NOT NULL,
    status        TEXT DEFAULT 'active' CHECK(status IN ('active','inactive')),
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS suggestions (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    content         TEXT NOT NULL,
    category        TEXT DEFAULT 'general',
    submitter_name  TEXT DEFAULT 'Anonymous',
    submitter_role  TEXT DEFAULT 'youth',
    status          TEXT DEFAULT 'pending' CHECK(status IN ('pending','reviewed','resolved')),
    admin_response  TEXT,
    responded_by    TEXT,
    created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS system_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    actor       TEXT NOT NULL,
    role        TEXT NOT NULL,
    action      TEXT NOT NULL,
    target      TEXT,
    details     TEXT,
    ip_address  TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS event_logs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id    INTEGER NOT NULL,
    user_id     INTEGER,
    first_name  TEXT,
    mi          TEXT,
    last_name   TEXT,
    suffix      TEXT,
    gender      TEXT,
    address     TEXT,
    timestamp   DATETIME DEFAULT CURRENT_TIMESTAMP,
    status      TEXT DEFAULT 'attended',
    FOREIGN KEY(event_id) REFERENCES events(id),
    FOREIGN KEY(user_id) REFERENCES users(id)
  );
`);

// ── FAQ Entries table (panelist suggestion #1) ──────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS faq_entries (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    question      TEXT NOT NULL,
    answer        TEXT NOT NULL,
    category      TEXT DEFAULT 'general',
    display_order INTEGER DEFAULT 0,
    status        TEXT DEFAULT 'published' CHECK(status IN ('published','draft','archived')),
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ── Event Feedback table — per-event comments and suggestions (Defense Revision #3) ─
db.exec(`
  CREATE TABLE IF NOT EXISTS event_feedback (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id      INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    display_name  TEXT NOT NULL,
    role_hint     TEXT DEFAULT 'youth',
    content       TEXT NOT NULL,
    parent_id     INTEGER DEFAULT NULL REFERENCES event_feedback(id) ON DELETE CASCADE,
    is_moderated  INTEGER DEFAULT 0,
    moderated_by  TEXT DEFAULT NULL,
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Add indexes for event_feedback if not present (idempotent)
try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_ef_event ON event_feedback(event_id);');
    db.exec('CREATE INDEX IF NOT EXISTS idx_ef_parent ON event_feedback(parent_id);');
} catch (e) {
    console.warn('[aSK Youth] event_feedback index creation skipped:', e.message);
}

// ── category_other_label column for events (panelist suggestion #2) ─────────
try {
    const evtCols = db.pragma('table_info(events)').map(c => c.name);
    if (!evtCols.includes('category_other_label')) {
        db.exec('ALTER TABLE events ADD COLUMN category_other_label TEXT;');
        console.log('[aSK Youth] events.category_other_label column added.');
    }
} catch (e) {
    console.warn('[aSK Youth] category_other_label migration skipped:', e.message);
}

// ===========================================================================
// ── Committee Access Control Boot Migration (Idempotent, Single Transaction)
// ── Rebuilds: users table to update CHECK constraint to include 'committee' and 'secretary'
// ── Adds: users.committee column, events.committee column, events.needs_review
// ── Migrates: 'officer' role rows → 'committee' (committee = NULL), categories → committees
// ── Safe to re-run: detects already-migrated table via sqlite_master
// ===========================================================================
function runCommitteeBootMigration() {
    const usersCreate = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
    const needsUserRebuild = !usersCreate || !usersCreate.sql.includes("'secretary'");

    db.pragma('foreign_keys = OFF');

    const migrateTx = db.transaction(() => {
        // 1. Rebuild users table if CHECK constraint doesn't have 'committee' yet
        if (needsUserRebuild) {
            console.log('[Migration] Rebuilding users table to permit "committee" role...');
            const oldCols = db.pragma('table_info(users)').map(c => c.name);
            const createdExpr = oldCols.includes('created_at') ? 'created_at' : 'CURRENT_TIMESTAMP';
            const updatedExpr = oldCols.includes('updated_at') ? 'updated_at' : 'CURRENT_TIMESTAMP';

            db.exec(`
                CREATE TABLE users_new (
                    id            INTEGER PRIMARY KEY AUTOINCREMENT,
                    username      TEXT NOT NULL UNIQUE,
                    password_hash TEXT NOT NULL,
                    role          TEXT NOT NULL CHECK(role IN ('admin','chairman','secretary','committee','officer','youth')),
                    committee     TEXT DEFAULT NULL CHECK(committee IS NULL OR committee IN ('health','education','economic','social','peacebuilding','governance','citizenship','environment','global','agriculture')),
                    full_name     TEXT NOT NULL,
                    status        TEXT DEFAULT 'active' CHECK(status IN ('active','inactive')),
                    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
                    updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP
                );
            `);

            // Copy rows, migrating any legacy 'officer' to 'committee' with committee = NULL
            db.exec(`
                INSERT INTO users_new (id, username, password_hash, role, committee, full_name, status, created_at, updated_at)
                SELECT
                    id,
                    username,
                    password_hash,
                    CASE WHEN role = 'officer' THEN 'committee' ELSE role END,
                    NULL,
                    full_name,
                    CASE WHEN status = 0 OR status = '0' OR status = 'inactive' THEN 'inactive' ELSE 'active' END,
                    ${createdExpr},
                    ${updatedExpr}
                FROM users;
            `);

            db.exec(`DROP TABLE users;`);
            db.exec(`ALTER TABLE users_new RENAME TO users;`);
            writeLog('System', 'migration', 'rebuild_users', 'users', 'Rebuilt users table with committee role and CHECK constraint', null);
            console.log('[Migration] users table rebuilt successfully.');
        }

        // 2. Add events.committee column if missing, and rebuild events if CHECK constraint on committee is missing
        const eventsCreate = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='events'").get();
        const needsEventsRebuild = !eventsCreate || !eventsCreate.sql.includes("'unassigned'");

        if (needsEventsRebuild) {
            console.log('[Migration] Rebuilding events table to apply CHECK constraint on committee (including "unassigned")...');
            db.exec(`
                CREATE TABLE events_new (
                    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
                    title                TEXT NOT NULL,
                    description          TEXT,
                    category             TEXT,
                    category_other_label TEXT,
                    date                 TEXT,
                    location             TEXT,
                    organizer            TEXT,
                    status               TEXT DEFAULT 'upcoming',
                    requirements         TEXT,
                    contact              TEXT,
                    time                 TEXT DEFAULT '',
                    attendees            INTEGER DEFAULT 0,
                    male_count           INTEGER DEFAULT 0,
                    female_count         INTEGER DEFAULT 0,
                    staff_count          INTEGER,
                    budget_allotted      REAL DEFAULT 0,
                    qr_token             TEXT,
                    qr_rotated_at        TEXT,
                    committee            TEXT NOT NULL DEFAULT 'general' CHECK(committee IN ('health','education','economic','social','peacebuilding','governance','citizenship','environment','global','agriculture','general','unassigned')),
                    needs_review         INTEGER DEFAULT 0
                );
            `);

            const existingCols = db.pragma('table_info(events)').map(c => c.name);
            const otherLabelExpr = existingCols.includes('category_other_label') ? 'category_other_label' : 'NULL';
            const committeeExpr = existingCols.includes('committee') ? "COALESCE(NULLIF(committee, ''), 'general')" : "'general'";
            const needsReviewExpr = existingCols.includes('needs_review') ? 'COALESCE(needs_review, 0)' : '0';
            const qrTokenExpr = existingCols.includes('qr_token') ? 'qr_token' : 'NULL';
            const qrRotExpr = existingCols.includes('qr_rotated_at') ? 'qr_rotated_at' : 'NULL';

            db.exec(`
                INSERT INTO events_new (
                    id, title, description, category, category_other_label, date, location, organizer, status,
                    requirements, contact, time, attendees, male_count, female_count, staff_count, budget_allotted,
                    qr_token, qr_rotated_at, committee, needs_review
                )
                SELECT
                    id, title, description, category, ${otherLabelExpr}, date, location, organizer, status,
                    requirements, contact, time, attendees, male_count, female_count, staff_count, budget_allotted,
                    ${qrTokenExpr}, ${qrRotExpr}, ${committeeExpr}, ${needsReviewExpr}
                FROM events;
            `);

            db.exec(`DROP TABLE events;`);
            db.exec(`ALTER TABLE events_new RENAME TO events;`);
            writeLog('System', 'migration', 'rebuild_events', 'events', 'Rebuilt events table with committee CHECK constraint (including unassigned)', null);
            console.log('[Migration] events table rebuilt successfully with committee CHECK constraint.');
        }

        // 3. Migrate old category → committee for existing events and re-map general-defaulted events
        const alreadyRemapped = db.prepare("SELECT COUNT(*) as c FROM system_logs WHERE action = 'remap_event_committees'").get()?.c > 0;
        if (!alreadyRemapped) {
            const remappingRules = [
                // Health
                { committee: 'health', where: "LOWER(category) IN ('health', 'medical_mission', 'blood_donation', 'wellness') OR LOWER(title) LIKE '%health%' OR LOWER(title) LIKE '%wellness%' OR LOWER(title) LIKE '%malusog%'" },
                // Education
                { committee: 'education', where: "LOWER(category) IN ('scholarship', 'seminar', 'education', 'als') OR LOWER(title) LIKE '%scholarship%' OR LOWER(title) LIKE '%school supply%' OR LOWER(title) LIKE '%edu-aksyon%' OR LOWER(title) LIKE '%skcentives%' OR LOWER(title) LIKE '%seminar%'" },
                // Economic Empowerment
                { committee: 'economic', where: "LOWER(category) IN ('livelihood', 'economic', 'job_fair') OR LOWER(title) LIKE '%livelihood%' OR LOWER(title) LIKE '%digital skills%'" },
                // Environment
                { committee: 'environment', where: "LOWER(category) IN ('environment', 'community service', 'clean_up') OR LOWER(title) LIKE '%clean-up%' OR LOWER(title) LIKE '%bayanihan brigada%' OR LOWER(title) LIKE '%basketbottle%' OR LOWER(title) LIKE '%tree planting%'" },
                // Citizenship
                { committee: 'citizenship', where: "LOWER(title) LIKE '%leadership summit%'" },
            ];

            let mapped = 0;
            for (const rule of remappingRules) {
                const info = db.prepare(`UPDATE events SET committee = ?, needs_review = 0 WHERE (committee = 'general' OR committee IS NULL OR committee = '') AND (${rule.where})`).run(rule.committee);
                mapped += info.changes;
            }

            // Normalize category casing for legacy rows
            db.exec(`
                UPDATE events SET category = 'health' WHERE LOWER(category) = 'health';
                UPDATE events SET category = 'livelihood' WHERE LOWER(category) = 'livelihood';
                UPDATE events SET category = 'sports' WHERE LOWER(category) = 'sports';
                UPDATE events SET category = 'community' WHERE LOWER(category) = 'community service';
                UPDATE events SET category = 'seminar' WHERE LOWER(category) = 'leadership';
            `);

            const unmappedEvents = db.prepare("SELECT id FROM events WHERE committee IS NULL OR committee = ''").all();
            for (const ev of unmappedEvents) {
                db.prepare("UPDATE events SET committee = 'general', needs_review = 1 WHERE id = ?").run(ev.id);
            }

            db.prepare("INSERT INTO system_logs (actor, role, action, target, details) VALUES (?, ?, ?, ?, ?)")
              .run('System', 'migration', 'remap_event_committees', 'events', `Re-mapped ${mapped} events to designated committees based on category and title keywords`);
            console.log(`[Migration] Re-mapped ${mapped} events to designated committees based on category and title keywords.`);
        }
    });

    migrateTx();
    db.pragma('foreign_keys = ON');

    const fkErrors = db.pragma('foreign_key_check');
    if (fkErrors.length > 0) {
        throw new Error('[Migration] PRAGMA foreign_key_check failed: ' + JSON.stringify(fkErrors));
    }
    console.log('[Migration] PRAGMA foreign_key_check passed.');
}

try {
    runCommitteeBootMigration();
    console.log('[aSK Youth] Committee access control migration complete.');
} catch (migErr) {
    console.error('[aSK Youth] CRITICAL: Committee migration failed:', migErr.message);
}

// Shared permanent user deletion helper — preserves attendee names in historical event_logs before unlinking user_id
function permanentlyDeleteUser(userObj) {
    db.prepare("UPDATE event_logs SET first_name = COALESCE(first_name, ?), last_name = COALESCE(last_name, '') WHERE user_id = ?")
      .run(userObj.full_name || 'Deleted User', userObj.id);
    db.prepare('UPDATE event_logs SET user_id = NULL WHERE user_id = ?').run(userObj.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(userObj.id);
}

// Seed default users if empty
const userCount = db.prepare('SELECT COUNT(*) as c FROM users').get();
if (userCount.c === 0) {
    const salt = bcrypt.genSaltSync(10);
    const insertUser = db.prepare('INSERT INTO users (username, full_name, role, committee, password_hash, status) VALUES (?, ?, ?, ?, ?, ?)');
    insertUser.run('sysadmin', 'System Administrator', 'admin', null, bcrypt.hashSync('admin2025', salt), 'active');
    insertUser.run('chairman', 'SK Chairperson', 'chairman', null, bcrypt.hashSync('chairman2025', salt), 'active');
    insertUser.run('youth', 'Juan Dela Cruz', 'youth', null, bcrypt.hashSync('youth2025', salt), 'active');
    console.log('[aSK Youth] Default users seeded (no officer role).');
}

let bootUsersMutated = false;

// Rename legacy root 'admin' username to 'sysadmin' if not yet migrated
try {
    const legacyAdmin = db.prepare("SELECT id FROM users WHERE username = 'admin'").get();
    const hasSysadmin = db.prepare("SELECT id FROM users WHERE username = 'sysadmin'").get();
    if (legacyAdmin && !hasSysadmin) {
        db.prepare("UPDATE users SET username = 'sysadmin', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(legacyAdmin.id);
        console.log('[aSK Youth] Migrated root admin username to sysadmin.');
        bootUsersMutated = true;
    }
} catch (migErr) {
    console.warn('[aSK Youth] Root admin rename migration skipped:', migErr.message);
}

// Lightweight idempotent sync: remove abandoned officer* / legacy test accounts & ensure 10 committees + secretary exist
const PROVISIONED_ACCOUNTS = [
    { username: 'secretary',   full_name: 'Jade Quilar',       role: 'secretary', committee: null },
    { username: 'healthcomm',  full_name: 'Clarisse Mendoza',  role: 'committee', committee: 'health' },
    { username: 'educomm',     full_name: 'Paolo Evangelista', role: 'committee', committee: 'education' },
    { username: 'econcomm',    full_name: 'Katrina Bautista',  role: 'committee', committee: 'economic' },
    { username: 'socialcomm',  full_name: 'Camille Soriano',   role: 'committee', committee: 'social' },
    { username: 'peacecomm',   full_name: 'Rafael Pangilinan', role: 'committee', committee: 'peacebuilding' },
    { username: 'govcomm',     full_name: 'Lorenzo Navarro',   role: 'committee', committee: 'governance' },
    { username: 'citizencomm', full_name: 'Andrea Dizon',      role: 'committee', committee: 'citizenship' },
    { username: 'envcomm',     full_name: 'Miguel Pascual',    role: 'committee', committee: 'environment' },
    { username: 'globalcomm',  full_name: 'Bianca Tolentino',  role: 'committee', committee: 'global' },
    { username: 'agricomm',    full_name: 'Gabriel Aquino',    role: 'committee', committee: 'agriculture' },
];
const LEGACY_TEST_USERNAMES = new Set([
    'secretaryjade', 'test_health_comm', 'committee_user',
    'socialcommittee', 'ecocommittee', 'educationcommittee',
    'mobicomm', 'envicomm', 'committeewong'
]);

try {
    const syncTx = db.transaction(() => {
        let removedCount = 0;
        let createdCount = 0;

        // 1. Remove abandoned officer accounts and old test placeholders
        const allUsers = db.prepare('SELECT id, username, full_name, role FROM users').all();
        for (const u of allUsers) {
            if (['sysadmin', 'admin', 'chairman'].includes(u.username)) continue;
            const uname = (u.username || '').toLowerCase();
            const fname = (u.full_name || '').toLowerCase();
            const isOfficer = uname.includes('officer') || fname.includes('officer') || u.role === 'officer';
            const isLegacyPlaceholder = LEGACY_TEST_USERNAMES.has(uname) || (u.role === 'committee' && fname.startsWith('test '));
            if (isOfficer || isLegacyPlaceholder) {
                permanentlyDeleteUser(u);
                removedCount++;
            }
        }

        // 2. Provision missing secretary + 10 committee accounts (never overwrite existing live edits)
        let salt = null;
        const insertStmt = db.prepare('INSERT INTO users (username, full_name, role, committee, password_hash, status) VALUES (?, ?, ?, ?, ?, ?)');
        for (const acct of PROVISIONED_ACCOUNTS) {
            const existsByUsername = db.prepare('SELECT id FROM users WHERE username = ?').get(acct.username);
            if (existsByUsername) continue;
            if (acct.role === 'secretary') {
                const activeSec = db.prepare("SELECT id FROM users WHERE role = 'secretary' AND status = 'active'").get();
                if (activeSec) continue;
            }
            if (!salt) salt = bcrypt.genSaltSync(10);
            const hash = bcrypt.hashSync(`${acct.username}04`, salt);
            insertStmt.run(acct.username, acct.full_name, acct.role, acct.committee, hash, 'active');
            createdCount++;
        }

        if (removedCount > 0 || createdCount > 0) {
            console.log(`[aSK Youth] Account sync complete: removed ${removedCount} abandoned/test account(s), provisioned ${createdCount} committee/secretary account(s).`);
            bootUsersMutated = true;
        }
    });
    syncTx();
} catch (syncErr) {
    console.warn('[aSK Youth] Committee/Secretary boot sync skipped:', syncErr.message);
}

if (bootUsersMutated) {
    await pushSnapshotToSupabase();
}

// Seed default suggestions if empty or sparse
const suggestionCount = db.prepare('SELECT COUNT(*) as c FROM suggestions').get();
if (suggestionCount.c < 5) {
    const stmt = db.prepare('INSERT INTO suggestions (content, category, submitter_name, submitter_role, status) VALUES (?, ?, ?, ?, ?)');
    stmt.run('Need more lights at the basketball court for evening games.', 'facility', 'Juan Dela Cruz', 'youth', 'pending');
    stmt.run('Requesting for basic first aid training workshop for students.', 'health', 'Maria Clara', 'youth', 'reviewed');
    stmt.run('The trash collection schedule in Zone 4 is irregular and needs fixing.', 'community', 'Anonymous', 'youth', 'pending');
    stmt.run('Proposed SK Inter-Barangay Volleyball League for Summer.', 'sports', 'Leonor Rivera', 'youth', 'resolved');
    stmt.run('Free Wi-Fi access at the Barangay SK Hall.', 'general', 'Crisostomo Ibarra', 'youth', 'pending');
    stmt.run('Livelihood program for out-of-school youth.', 'livelihood', 'Basilio Santos', 'youth', 'pending');
    console.log('[aSK Youth] Sparse suggestions detected. Seeded with realistic data.');
}

// Seed default system logs if empty or sparse
const logCount = db.prepare('SELECT COUNT(*) as c FROM system_logs').get();
if (logCount.c < 5) {
    const stmt = db.prepare('INSERT INTO system_logs (actor, role, action, target, details, ip_address) VALUES (?, ?, ?, ?, ?, ?)');
    stmt.run('System Administrator', 'admin', 'login_success', 'admin', 'Login via dashboard', '127.0.0.1');
    stmt.run('SK Chairperson', 'chairman', 'login_success', 'chairman', 'Login via mobile', '192.168.1.15');
    stmt.run('SK Committee Member', 'committee', 'login_success', 'committee_user', 'Login via web', '192.168.1.20');
    stmt.run('Juan Dela Cruz', 'youth', 'login_success', 'youth', 'Login via web', '192.168.1.25');
    stmt.run('System Administrator', 'admin', 'update_user', 'committee_user', 'Assigned committee: health', '127.0.0.1');
    stmt.run('SK Chairperson', 'chairman', 'view_reports', 'reports', 'Generated Q4 financial report', '192.168.1.15');
    console.log('[aSK Youth] Sparse logs detected. Seeded with realistic data.');
}

// Seed starter FAQ entries if table empty
const faqCount = db.prepare('SELECT COUNT(*) as c FROM faq_entries').get();
if (faqCount.c === 0) {
    const faqInsert = db.prepare('INSERT INTO faq_entries (question, answer, category, display_order, status) VALUES (?, ?, ?, ?, ?)');
    const seedFaqs = db.transaction(() => {
        faqInsert.run('What is aSK//YOUTH AI?', 'aSK//YOUTH AI is an AI-powered platform built for the Sangguniang Kabataan (SK) of Barangay Concepcion Dos, Marikina City. It helps SK officials manage events, track attendance, generate official documents, and allows youth constituents to query SK programs and submit suggestions — all in one unified system.', 'general', 1, 'published');
        faqInsert.run('How do I view upcoming SK events?', 'Navigate to the "Event Management" module from the sidebar, or ask the AI Assistant: "What are the upcoming SK events?" It will display real-time event information from the database.', 'events', 2, 'published');
        faqInsert.run('How does QR attendance scanning work?', 'Each SK event has a unique QR code. Scan it with your phone camera or the in-app QR Scanner. Registered members are automatically logged; guests enter their name and details on the scan screen. Attendance is recorded instantly.', 'attendance', 3, 'published');
        faqInsert.run("What should I do if the QR code won't scan?", 'Ensure your camera is focused and there is good lighting. If the issue persists, ask an SK committee member to refresh the QR code for that event, or approach the committee member on duty to have your attendance manually recorded.', 'attendance', 4, 'published');
        faqInsert.run('How do I submit a suggestion or feedback to the SK?', 'Go to the "Suggestions" module in the sidebar, type your suggestion, choose a category, and submit. SK committee members and the Chairperson can review and respond. Submissions can be kept anonymous.', 'participation', 5, 'published');
        faqInsert.run('What is the ABYIP?', 'ABYIP stands for Annual Barangay Youth Investment Program — the official budget and project plan for SK-funded youth programs for the year. It outlines planned projects, objectives, target beneficiaries, and allocated budgets. You can ask the AI Assistant about specific ABYIP projects.', 'general', 6, 'published');
        faqInsert.run('Can I ask the AI about past SK programs and budgets?', 'Yes! The AI Assistant is knowledgeable about general SK programs and services. Specific historical budget details may be available to SK committee members. Feel free to ask — the assistant will share what it is authorized to provide based on your role.', 'general', 7, 'published');
        faqInsert.run('Where do I find events happening near me?', 'All SK events are held within Barangay Concepcion Dos, Marikina City, unless stated otherwise. Check the "Event Management" module or ask the AI: "Are there any events this month?"', 'events', 8, 'published');
    });
    seedFaqs();
    console.log('[aSK Youth] Starter FAQ entries seeded (8 entries).');
}

// ── Boot diagnostics — timestamped row counts for incident investigation ─────
try {
    const _bootUsers  = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
    const _bootEvents = db.prepare('SELECT COUNT(*) as c FROM events').get().c;
    const _bootFaqs   = db.prepare("SELECT COUNT(*) as c FROM faq_entries WHERE status='published'").get().c;
    console.log(`[aSK Boot] ${new Date().toISOString()} — users: ${_bootUsers}, events: ${_bootEvents}, published_faqs: ${_bootFaqs}`);
} catch (_bootErr) {
    console.warn('[aSK Boot] Row count diagnostics failed:', _bootErr.message);
}

// Helper function to write system logs safely
function writeLog(actor, role, action, target, details, ip) {
    try {
        db.prepare('INSERT INTO system_logs (actor, role, action, target, details, ip_address) VALUES (?, ?, ?, ?, ?, ?)')
          .run(actor || 'System', role || 'system', action, target || null, details || null, ip || null);
    } catch (err) {
        console.error('[writeLog] Failed to record log:', err.message);
    }
}

// --- Authentication & Session Routes ---
const JWT_SECRET = process.env.JWT_SECRET || 'askyouth_super_secret_jwt_key_2026';

// ---------------------------------------------------------------------------
// JWT Middleware — verifyJWT(req, res, next)
// Validates Bearer token and attaches a fresh DB-derived user to req.authUser.
// Rejects inactive users. Committee is always read from DB, never from JWT.
// ---------------------------------------------------------------------------
function verifyJWT(req, res, next) {
    const authHeader = req.headers.authorization;
    let token = null;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.split(' ')[1];
    } else if (req.query && req.query.token) {
        token = req.query.token;
    }

    if (!token) {
        return res.status(401).json({ error: 'Authentication required.' });
    }
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.isGuest) {
            req.authUser = { id: null, username: 'youth_member', role: 'youth', full_name: 'Youth Member', isGuest: true };
            return next();
        }
        // Always derive user fresh from DB so committee changes take effect immediately
        const user = db.prepare(
            'SELECT id, username, full_name, role, committee, status FROM users WHERE id = ?'
        ).get(decoded.id);
        if (!user) return res.status(401).json({ error: 'User not found.' });
        if (user.status !== 'active') return res.status(403).json({ error: 'Account is inactive.' });
        req.authUser = user;
        next();
    } catch (err) {
        return res.status(401).json({ error: 'Invalid or expired token.' });
    }
}

// verifyAdmin — requires admin or chairman role (for user CRUD and audit routes)
function verifyAdmin(req, res, next) {
    verifyJWT(req, res, () => {
        if (!isAdmin(req.authUser) && !isChairman(req.authUser)) {
            return res.status(403).json({ error: 'Forbidden: admin or chairman access required.' });
        }
        next();
    });
}

// verifyElevated — requires admin, chairman, secretary, or committee role
function verifyElevated(req, res, next) {
    verifyJWT(req, res, () => {
        if (!isElevated(req.authUser)) {
            return res.status(403).json({ error: 'Forbidden: elevated access required.' });
        }
        next();
    });
}

// verifyFinance — requires admin, chairman, or secretary (budget data)
function verifyFinance(req, res, next) {
    verifyJWT(req, res, () => {
        if (!canReadBudget(req.authUser)) {
            return res.status(403).json({ error: 'Forbidden: budget data requires Admin, Chairman, or Secretary access.' });
        }
        next();
    });
}

// verifyControl — requires chairman, secretary, or committee (event control tier, D4)
// Note: admin is intentionally excluded from control writes but may read via verifyElevated
function verifyControl(req, res, next) {
    verifyJWT(req, res, () => {
        if (!isChairman(req.authUser) && !isSecretary(req.authUser) && !isCommittee(req.authUser)) {
            return res.status(403).json({ error: 'Forbidden: event control requires Chairman, Secretary, or Committee access.' });
        }
        next();
    });
}

// ---------------------------------------------------------------------------
// GET /api/committees — Single source of truth for 10 Centers of Participation
// Public endpoint for frontend selectors (no duplicated lists).
// ---------------------------------------------------------------------------
app.get('/api/committees', (req, res) => {
    if (req.query.categories === 'true' || req.query.detailed === 'true') {
        return res.json({
            committees: COMMITTEES,
            categories: COMMITTEE_EVENT_CATEGORIES
        });
    }
    res.json(COMMITTEES);
});

app.get('/api/committees/categories', (_req, res) => {
    res.json(COMMITTEE_EVENT_CATEGORIES);
});

// ---------------------------------------------------------------------------
// Login lockout — in-memory per-username tracking.
// 5 consecutive failures → 15-minute lockout. Resets on correct login or expiry.
// ---------------------------------------------------------------------------
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS   = 15 * 60 * 1000; // 15 minutes
const loginAttempts      = new Map(); // username → { count, lockedUntil }

function checkLockout(username) {
    const entry = loginAttempts.get(username);
    if (!entry) return null;
    if (entry.lockedUntil && Date.now() < entry.lockedUntil) {
        const remainingSec = Math.ceil((entry.lockedUntil - Date.now()) / 1000);
        return { locked: true, remainingSec };
    }
    return null;
}

function recordFailedAttempt(username) {
    const entry = loginAttempts.get(username) || { count: 0, lockedUntil: null };
    entry.count += 1;
    if (entry.count >= LOGIN_MAX_ATTEMPTS) {
        entry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
        console.warn(`[Auth] Account locked: ${username} (${entry.count} failed attempts).`);
    }
    loginAttempts.set(username, entry);
    return entry;
}

function clearFailedAttempts(username) {
    loginAttempts.delete(username);
}

app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;
    const ip = req.ip || req.socket.remoteAddress;
    if (!username || !password) {
        writeLog('Unknown', 'guest', 'login_fail', username, 'Missing credentials', ip);
        return res.status(400).json({ error: 'Username and password required' });
    }

    // Check lockout BEFORE touching the DB — avoids timing leaks
    const lockoutStatus = checkLockout(username);
    if (lockoutStatus && lockoutStatus.locked) {
        const mins = Math.ceil(lockoutStatus.remainingSec / 60);
        writeLog(username, 'guest', 'login_fail', username, `Account locked — ${lockoutStatus.remainingSec}s remaining`, ip);
        return res.status(429).json({
            error: `Account temporarily locked due to too many failed attempts. Try again in ${mins} minute${mins !== 1 ? 's' : ''}.`,
            locked: true,
            remainingSec: lockoutStatus.remainingSec
        });
    }

    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
        const entry = recordFailedAttempt(username);
        const attemptsLeft = LOGIN_MAX_ATTEMPTS - entry.count;
        writeLog(username, 'guest', 'login_fail', username, `Invalid credentials (attempt ${entry.count}/${LOGIN_MAX_ATTEMPTS})`, ip);
        if (entry.lockedUntil) {
            return res.status(401).json({ error: `Invalid credentials. Account locked for 15 minutes.`, locked: true, remainingSec: Math.ceil((entry.lockedUntil - Date.now()) / 1000) });
        }
        return res.status(401).json({ error: `Invalid username or password. ${attemptsLeft} attempt${attemptsLeft !== 1 ? 's' : ''} remaining before lockout.`, attemptsLeft });
    }
    if (user.status === 'inactive') {
        writeLog(username, user.role, 'login_fail', username, 'Account inactive', ip);
        return res.status(403).json({ error: 'Account is deactivated. Contact the System Administrator.' });
    }
    // Successful — clear failed attempts
    clearFailedAttempts(username);
    const token = jwt.sign({ id: user.id, username: user.username, role: user.role, full_name: user.full_name }, JWT_SECRET, { expiresIn: '24h' });
    writeLog(user.full_name, user.role, 'login_success', user.username, 'Successful authentication', ip);
    const { password_hash, ...safeUser } = user;
    res.json({ token, user: safeUser });
});

app.post('/api/auth/youth-login', (req, res) => {
    const ip = req.ip || req.socket.remoteAddress;
    const token = jwt.sign({ id: null, username: 'youth_member', role: 'youth', full_name: 'Youth Member', isGuest: true }, JWT_SECRET, { expiresIn: '12h' });
    writeLog('Youth', 'youth', 'login_success', 'youth_member', 'Youth authentication', ip);
    res.json({ token, user: { role: 'youth', full_name: 'Youth Member', username: 'youth_member', isGuest: true } });
});

app.post('/api/auth/logout', (req, res) => {
    const actor = req.headers['x-actor'] || 'User';
    const role  = req.headers['x-role'] || 'user';
    const ip    = req.ip || req.socket.remoteAddress;
    writeLog(actor, role, 'logout', null, 'Session closed', ip);
    res.json({ success: true });
});

app.get('/api/auth/me', (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });
    const token = authHeader.split(' ')[1];
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.isGuest) {
            return res.json({ user: { role: 'youth', isGuest: true, full_name: 'Guest Youth', username: 'guest' } });
        }
        const user = db.prepare('SELECT id, username, full_name, role, committee, status, created_at FROM users WHERE id = ?').get(decoded.id);
        if (!user || user.status === 'inactive') return res.status(401).json({ error: 'User invalid or inactive' });
        res.json({ user });
    } catch (err) {
        res.status(401).json({ error: 'Invalid token' });
    }
});

function resolveActiveRole(req) {
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
        try {
            const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
            if (decoded.role === 'admin') return 'system_admin';
            return decoded.role || 'youth';
        } catch (_) { /* fall through */ }
    }
    return 'youth';
}

function buildFullSystemPrompt(eventContext, activeRole, clientDateString = null) {
    const roleForPrompt = activeRole === 'admin' ? 'system_admin' : (activeRole || 'youth');
    const runtimeBlock = buildRuntimeInjection(roleForPrompt, pythonToolsOnline);
    const clientDateBlock = clientDateString ? `\n[CRITICAL SYSTEM INSTRUCTION: The user's CURRENT DATE AND TIME is exactly "${clientDateString}". If asked about today's date, tomorrow's date, or any time-relative questions, you MUST base your answer on this exact date.]\n` : '';
    return runtimeBlock + clientDateBlock + systemPrompt + (eventContext || '');
}

function messagesToRoleFormat(messages) {
    return messages
        .filter(m => m.role === 'user' || m.role === 'assistant')
        .map(m => ({ role: m.role, content: String(m.content || '') }));
}

async function compressChatHistory(messages) {
    const roleMessages = messagesToRoleFormat(messages);
    if (!pythonToolsOnline || roleMessages.length === 0) return roleMessages;
    try {
        const res = await axios.post(CONTEXT_URL, {
            messages: roleMessages,
            system_prompt_tokens: 1200,
            context_size: contextSize,
            reserve_tokens: 1500,
        }, { timeout: 20000 });
        return res.data?.messages || roleMessages;
    } catch (err) {
        console.warn('[Python Tools] context_manager unavailable:', err.message);
        return roleMessages;
    }
}

// ── Deterministic tool result formatters (no second LLM call needed) ───────
function formatToolResult(toolName, result, cleanResponse) {
    const intro = cleanResponse ? cleanResponse + '\n\n' : '';

    if (result?.status === 'error') {
        return `${intro}Sorry, I wasn't able to complete the ${toolName} request: ${result.message}`;
    }

    switch (toolName) {
        case 'budget_estimator': {
            const lineItems = (result.line_items || [])
                .map(li => `  • ${li.item}: ₱${Number(li.amount).toLocaleString('en-PH', { minimumFractionDigits: 2 })}`)
                .join('\n');
            const total = Number(result.total).toLocaleString('en-PH', { minimumFractionDigits: 2 });
            const subtotal = Number(result.subtotal).toLocaleString('en-PH', { minimumFractionDigits: 2 });
            return `${intro}Here is the estimated budget for your ${result.activity_type} with ${result.participants} participants${result.include_meals ? ' (meals included)' : ''}:\n\nBudget Breakdown\n${lineItems}\n\nSubtotal: ₱${subtotal}\nEstimated Total: ₱${total}\n\n${result.compliance_note || ''}`.trim();
        }
        case 'document_generator': {
            const downloadUrl = result.download_url || '';
            const preview = result.preview || '';
            return `${intro}The document has been generated successfully.\n\n${preview ? '**' + preview + '**\n\n' : ''}[📥 Download DOCX Document](${downloadUrl})`.trim();
        }
        case 'attendance_exporter': {
            const dlUrl = result.download_url || result.url || '';
            const count = result.count != null ? `Total attendees exported: ${result.count}.` : '';
            return `${intro}Attendance list exported successfully. ${count}${dlUrl ? '\n\nDownload: ' + dlUrl : ''}`.trim();
        }
        case 'narrative_compiler': {
            const narrative = result.narrative || result.text || '';
            return `${intro}${narrative}`.trim();
        }
        case 'summary_generator': {
            const summary = result.summary || result.text || '';
            return `${intro}${summary}`.trim();
        }
        default: {
            // Generic fallback — show JSON-free summary
            const keys = Object.keys(result).filter(k => !['status'].includes(k));
            const parts = keys.map(k => `${k}: ${JSON.stringify(result[k])}`).join('\n');
            return `${intro}Tool result (${toolName}):\n${parts}`.trim();
        }
    }
}

async function postProcessAIResponse(rawReply, { fullSystemPrompt, chatHistoryArr, userPrompt, onToken }) {
    let text = String(rawReply || '').trim();
    if (!text) return { finalReply: text, toolUsed: null };

    if (pythonToolsOnline) {
        try {
            const langRes = await axios.post(LANGUAGE_URL, { text, language: 'auto' }, { timeout: 30000 });
            if (langRes.data?.corrected) text = langRes.data.corrected;
        } catch (err) {
            console.warn('[Python Tools] language_corrector unavailable:', err.message);
        }
    }

    if (!pythonToolsOnline) return { finalReply: text.replace(/<TOOL>[\s\S]*?<\/TOOL>/g, '').trim(), toolUsed: null };

    try {
        const routed = await axios.post(ROUTER_URL, { raw_response: text }, { timeout: 90000 });
        const data = routed.data;
        if (data?.has_tool) {
            const formatted = formatToolResult(data.tool, data.tool_result, data.clean_response);
            // Stream formatted result token-by-token if onToken is provided
            if (onToken && formatted) {
                // Send in chunks to simulate streaming
                const chunkSize = 40;
                for (let i = 0; i < formatted.length; i += chunkSize) {
                    onToken(formatted.slice(i, i + chunkSize));
                }
            }
            return { finalReply: formatted, toolUsed: data.tool || null };
        }
        return { finalReply: (data?.clean_response || text).trim(), toolUsed: null };
    } catch (err) {
        console.warn('[Python Tools] tool_router unavailable:', err.message);
        return { finalReply: text.replace(/<TOOL>[\s\S]*?<\/TOOL>/g, '').trim(), toolUsed: null };
    }
}

// --- Admin Analytics & Logging API Routes ---
app.get('/api/admin/stats', (req, res) => {
    // Require a valid JWT — inline auth check
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized — missing token' });
    }
    let decoded;
    try { decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET); }
    catch { return res.status(401).json({ error: 'Unauthorized — invalid token' }); }

    // Derive viewer from DB for finance tier check
    let viewer = null;
    if (!decoded.isGuest && decoded.id) {
        viewer = db.prepare('SELECT id, role, committee, status FROM users WHERE id = ?').get(decoded.id);
        if (!viewer || viewer.status !== 'active') return res.status(403).json({ error: 'Account inactive or not found.' });
    }

    try {
        const actor = req.headers['x-actor'] || 'Admin';
        const role  = viewer?.role || decoded.role || 'unknown';
        writeLog(actor, role, 'view_dashboard_stats', 'analytics', 'Accessed overview telemetry', req.ip);

        const totalEvents        = db.prepare('SELECT COUNT(*) as c FROM events').get().c || 0;
        const totalAttendees     = db.prepare('SELECT COALESCE(SUM(attendees), 0) as c FROM events').get().c || 0;
        const pendingSuggestions = db.prepare("SELECT COUNT(*) as c FROM suggestions WHERE status = 'pending'").get().c || 0;
        const activeUsers        = db.prepare("SELECT COUNT(*) as c FROM users WHERE status = 'active'").get().c || 0;

        const response = { totalEvents, totalAttendees, pendingSuggestions, activeUsers };

        // Budget total — finance tier (admin, chairman, secretary).
        if (canReadBudget(viewer)) {
            const totalBudget = db.prepare('SELECT COALESCE(SUM(budget_allotted), 0) as c FROM events').get().c || 0;
            response.totalBudget = totalBudget;
        }

        res.json(response);
    } catch (err) {
        console.error('[Admin Stats] Error:', err.message);
        res.status(500).json({ error: 'Failed to fetch stats' });
    }
});

app.get('/api/admin/logs', verifyAdmin, (req, res) => {
    try {
        const actor = req.authUser.full_name || 'Admin';
        const role  = req.authUser.role || 'admin';
        writeLog(actor, role, 'view_system_logs', 'logs', `Accessed audit logs page ${req.query.page || 1}`, req.ip);

        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 50;
        const offset = (page - 1) * limit;
        const actorFilter = req.query.actor ? `%${req.query.actor}%` : null;
        const actionFilter = req.query.action ? `%${req.query.action}%` : null;

        let baseQuery = 'FROM system_logs WHERE 1=1';
        const params = [];
        if (actorFilter) { baseQuery += ' AND actor LIKE ?'; params.push(actorFilter); }
        if (actionFilter) { baseQuery += ' AND action LIKE ?'; params.push(actionFilter); }

        const total = db.prepare(`SELECT COUNT(*) as c ${baseQuery}`).get(...params).c;
        const logs = db.prepare(`SELECT * ${baseQuery} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

        res.json({ logs, total, page, totalPages: Math.ceil(total / limit) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/admin/participation', verifyElevated, (req, res) => {
    try {
        // Return participation data — budget excluded for non-finance viewers
        const rows = db.prepare('SELECT id, title, category, committee, date, attendees, male_count, female_count, budget_allotted FROM events ORDER BY attendees DESC').all();
        const financeViewer = canReadBudget(req.authUser);
        const list = rows.map(r => {
            const { budget_allotted, ...rest } = r;
            if (financeViewer) rest.budget_allotted = budget_allotted;
            return rest;
        });
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/admin/budget', verifyFinance, (req, res) => {
    try {
        const actor = req.authUser.full_name || 'Finance';
        const role  = req.authUser.role;
        writeLog(actor, role, 'view_budget_data', 'budget', 'Accessed budget breakdown', req.ip);
        const list = db.prepare('SELECT category, SUM(budget_allotted) as total_budget, COUNT(*) as count FROM events GROUP BY category').all();
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/admin/ai-logs — returns the in-memory ring buffer newest-first.
// Gated: valid JWT + admin or chairman role only. No disk reads — pure in-memory.
app.get('/api/admin/ai-logs', (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ error: 'Unauthorized — missing token' });
    }
    let decoded;
    try { decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET); }
    catch { return res.status(401).json({ error: 'Unauthorized — invalid token' }); }
    const role = decoded.role || req.headers['x-role'] || '';
    if (!['admin', 'system_admin', 'chairman'].includes(role)) {
        return res.status(403).json({ error: 'Forbidden — admin or chairman access required' });
    }
    res.json({ entries: [...AI_LOG_RING].reverse(), total: AI_LOG_RING.length, max: LOG_RING_MAX });
});

// --- User Management API Routes ---
app.get('/api/users', verifyAdmin, (req, res) => {
    try {
        const actor = req.authUser.full_name || 'Admin';
        const role  = req.authUser.role || 'admin';
        writeLog(actor, role, 'view_user_list', 'users', 'Accessed user management roster', req.ip);

        const users = db.prepare('SELECT id, username, full_name, role, committee, status, created_at FROM users ORDER BY created_at DESC').all();

        // Enrich each user with live lockout info from in-memory map
        const now = Date.now();
        const enriched = users.map(u => {
            const entry = loginAttempts.get(u.username);
            if (entry && entry.lockedUntil && now < entry.lockedUntil) {
                return { ...u, locked: true, lockedRemainingSec: Math.ceil((entry.lockedUntil - now) / 1000) };
            }
            return { ...u, locked: false, lockedRemainingSec: 0 };
        });
        res.json(enriched);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users', verifyAdmin, (req, res) => {
    const { username, full_name, role, committee, password, status, admin_token } = req.body;
    const actor = req.authUser.full_name || 'Admin';
    const actorRole = req.authUser.role || 'admin';
    const ip = req.ip || req.socket.remoteAddress;

    if (!username || !full_name || !role || !password) {
        return res.status(400).json({ error: 'All fields are required' });
    }

    // Validate allowed roles — 'officer' is legacy DB-only; never accept it via API
    const ALLOWED_ROLES = ['admin', 'chairman', 'secretary', 'committee', 'youth'];
    if (!ALLOWED_ROLES.includes(role)) {
        return res.status(400).json({ error: `Invalid role: "${role}". Allowed: ${ALLOWED_ROLES.join(', ')}` });
    }

    try {
        validateUserCommittee(role, committee || null);
    } catch (valErr) {
        return res.status(400).json({ error: valErr.message });
    }

    // Enforce at most one active chairman and one active secretary (D13)
    const SINGLETON_ROLES = ['chairman', 'secretary'];
    if (SINGLETON_ROLES.includes(role)) {
        const existing = db.prepare(
            "SELECT COUNT(*) as c FROM users WHERE role = ? AND status = 'active'"
        ).get(role);
        if (existing.c > 0) {
            return res.status(409).json({ error: `Only one active ${role} account is allowed. Deactivate the existing ${role} first.` });
        }
    }

    if (role === 'admin') {
        const expectedToken = process.env.ADMIN_CREATION_TOKEN || 'SECRET_ADMIN_TOKEN_123';
        if (!admin_token || admin_token !== expectedToken) {
            return res.status(401).json({ error: 'Invalid or missing admin authorization token' });
        }
    }

    try {
        const salt = bcrypt.genSaltSync(10);
        const hash = bcrypt.hashSync(password, salt);
        const stmt = db.prepare('INSERT INTO users (username, full_name, role, committee, password_hash, status) VALUES (?, ?, ?, ?, ?, ?)');
        const result = stmt.run(username.trim(), full_name.trim(), role, committee || null, hash, status || 'active');
        writeLog(actor, actorRole, 'create_user', username, `Created account for ${full_name} (${role}${committee ? ` - ${committee}` : ''})`, ip);
        res.json({ id: result.lastInsertRowid, message: 'User created successfully' });
        scheduleSnapshot();
    } catch (err) {
        if (err.message.includes('UNIQUE')) return res.status(400).json({ error: 'Username already exists' });
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/users/:id', verifyAdmin, (req, res) => {
    const { id } = req.params;
    const { full_name, role, committee, status, password, admin_token } = req.body;
    const actor = req.authUser.full_name || 'Admin';
    const actorRole = req.authUser.role || 'admin';
    const ip = req.ip || req.socket.remoteAddress;

    try {
        const targetUser = db.prepare('SELECT username, role, committee FROM users WHERE id = ?').get(id);
        if (!targetUser) return res.status(404).json({ error: 'User not found' });

        // Authorization token required for ALL modifications (not just password changes)
        const expectedToken = process.env.ADMIN_CREATION_TOKEN || 'SECRET_ADMIN_TOKEN_123';
        if (!admin_token || admin_token !== expectedToken) {
            return res.status(401).json({ error: 'Invalid or missing admin authorization token. All account modifications require the admin token.' });
        }

        const effectiveRole = role !== undefined ? role : targetUser.role;
        const effectiveCommittee = committee !== undefined ? (committee || null) : (role !== undefined && role !== 'committee' ? null : targetUser.committee);

        // Validate role (no legacy 'officer' via API)
        const ALLOWED_ROLES = ['admin', 'chairman', 'secretary', 'committee', 'youth'];
        if (role !== undefined && !ALLOWED_ROLES.includes(effectiveRole)) {
            return res.status(400).json({ error: `Invalid role: "${effectiveRole}". Allowed: ${ALLOWED_ROLES.join(', ')}` });
        }

        try {
            validateUserCommittee(effectiveRole, effectiveCommittee);
        } catch (valErr) {
            return res.status(400).json({ error: valErr.message });
        }

        // Enforce singleton roles — at most one active chairman, one active secretary (D13)
        const SINGLETON_ROLES = ['chairman', 'secretary'];
        if (role !== undefined && SINGLETON_ROLES.includes(effectiveRole) && effectiveRole !== targetUser.role) {
            const existing = db.prepare(
                "SELECT COUNT(*) as c FROM users WHERE role = ? AND status = 'active' AND id != ?"
            ).get(effectiveRole, id);
            if (existing.c > 0) {
                return res.status(409).json({ error: `Only one active ${effectiveRole} account is allowed. Deactivate the existing ${effectiveRole} first.` });
            }
        }

        if (password) {
            if (password.length < 6) {
                return res.status(400).json({ error: 'New password must be at least 6 characters.' });
            }
        }

        const updates = [];
        const params = [];
        if (full_name) { updates.push('full_name = ?'); params.push(full_name.trim()); }
        if (role) { updates.push('role = ?'); params.push(role); }
        if (committee !== undefined || (role !== undefined && role !== 'committee')) {
            updates.push('committee = ?');
            params.push(effectiveCommittee);
        }
        if (status) { updates.push('status = ?'); params.push(status); }
        if (password) {
            updates.push('password_hash = ?');
            params.push(bcrypt.hashSync(password, bcrypt.genSaltSync(10)));
        }
        if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' });

        params.push(id);
        db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        writeLog(actor, actorRole, 'update_user', targetUser.username, `Updated attributes: ${Object.keys(req.body).filter(k => k !== 'admin_token').join(', ')}`, ip);
        res.json({ success: true });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/users/:id', verifyAdmin, (req, res) => {
    const { id } = req.params;
    const isPermanent = req.query.permanent === 'true';
    const actor = req.authUser.full_name || 'Admin';
    const actorRole = req.authUser.role || 'admin';
    const ip = req.ip || req.socket.remoteAddress;

    try {
        const targetUser = db.prepare('SELECT id, username, full_name FROM users WHERE id = ?').get(id);
        if (!targetUser) return res.status(404).json({ error: 'User not found' });

        if (targetUser.username === 'sysadmin' || targetUser.username === 'admin') {
            return res.status(403).json({ error: 'The protected system admin account cannot be deactivated or deleted.' });
        }
        if (Number(targetUser.id) === Number(req.authUser.id)) {
            return res.status(400).json({ error: 'You cannot deactivate or delete the account you are currently signed into.' });
        }

        if (isPermanent) {
            const deleteTx = db.transaction((u) => permanentlyDeleteUser(u));
            deleteTx(targetUser);
            clearFailedAttempts(targetUser.username);
            writeLog(actor, actorRole, 'permanent_delete_user', targetUser.username, `Permanently deleted user account (${targetUser.full_name})`, ip);
            res.json({ success: true, permanent: true });
            scheduleSnapshot();
            return;
        }

        // Safe deactivate (table Deactivate button)
        db.prepare("UPDATE users SET status = 'inactive' WHERE id = ?").run(id);
        // Also clear any active lockout for this user
        clearFailedAttempts(targetUser.username);
        writeLog(actor, actorRole, 'delete_user', targetUser.username, 'Deactivated user account', ip);
        res.json({ success: true, permanent: false });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Admin: manually lift a login lockout for a specific username
app.post('/api/admin/unlock-user', verifyAdmin, (req, res) => {
    const { username } = req.body;
    const actor = req.authUser.full_name || 'Admin';
    const actorRole = req.authUser.role || 'admin';
    const ip = req.ip || req.socket.remoteAddress;
    if (!username) return res.status(400).json({ error: 'username required' });
    const hadLock = loginAttempts.has(username);
    clearFailedAttempts(username);
    writeLog(actor, actorRole, 'unlock_user', username, `Admin manually lifted login lockout (was locked: ${hadLock})`, ip);
    res.json({ success: true, message: `Lockout cleared for ${username}` });
});


// --- Suggestions Module API Routes ---
app.get('/api/suggestions', (req, res) => {
    try {
        const list = db.prepare('SELECT * FROM suggestions ORDER BY created_at DESC').all();
        res.json(list);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/suggestions', (req, res) => {
    const { content, category, submitter_name, submitter_role } = req.body;
    const ip = req.ip || req.socket.remoteAddress;
    if (!content) return res.status(400).json({ error: 'Content is required' });
    try {
        const stmt = db.prepare('INSERT INTO suggestions (content, category, submitter_name, submitter_role) VALUES (?, ?, ?, ?)');
        const resDb = stmt.run(content.trim(), category || 'general', submitter_name || 'Anonymous', submitter_role || 'youth');
        writeLog(submitter_name || 'Anonymous', submitter_role || 'youth', 'create_suggestion', `ID ${resDb.lastInsertRowid}`, 'Submitted feedback', ip);
        res.json({ id: resDb.lastInsertRowid, success: true });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/suggestions/:id', (req, res) => {
    const { id } = req.params;
    const { status, admin_response, responded_by } = req.body;
    const actor = req.headers['x-actor'] || responded_by || 'Admin';
    const actorRole = req.headers['x-role'] || 'admin';
    const ip = req.ip || req.socket.remoteAddress;

    try {
        db.prepare('UPDATE suggestions SET status = ?, admin_response = ?, responded_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
          .run(status || 'reviewed', admin_response || '', responded_by || 'Admin', id);
        writeLog(actor, actorRole, 'update_suggestion', `ID ${id}`, `Status changed to ${status}`, ip);
        res.json({ success: true });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Detect whether the user's query is asking about events/programs
const EVENT_KEYWORDS = /\b(event|events|program|programs|activity|activities|schedule|upcoming|calendar|sports|scholarship|seminar|training|workshop|assembly|clean.?up|fun.?run|livelihood|kabataan|supply|assistance|incentive|mayroon|anong|kelan|saan|paano|list|show|what.*happening|what.*planned|magkano|gaano|budget|attendees|attendance|staff|cultural|health|ilan|participants|happen|happening|fetch|records|record|registered|registrant|registrants|who attended|how many|participants|seminar|leadership|sports fest|clean.?up|general assembly|report|accomplishment|summary|naka.?schedule|susunod|pinakamalapit|aktibo|iskedyul|gaganapin|darating|nalalapit|events natin|programa|aktibidad)\b/i;

function isEventQuery(text) {
    return EVENT_KEYWORDS.test(text);
}

function fetchEventsAsContext(filterStatus, user) {
    let rows;
    if (filterStatus) {
        rows = db.prepare('SELECT * FROM events WHERE status = ? ORDER BY date ASC').all(filterStatus);
    } else {
        rows = db.prepare('SELECT * FROM events ORDER BY date DESC').all();
    }
    if (rows.length === 0) return null;
    const financeViewer = user && canReadBudget(user);
    const formatted = rows.map(e => {
        const caps = user ? getViewerCaps(user, e) : new Set(['public']);
        const safe = serializeEvent(e, caps);
        let entry = `- ${safe.title} (${safe.status?.toUpperCase() || 'UPCOMING'})\n  Date: ${safe.date}${safe.time ? ' at ' + safe.time : ''}\n  Category: ${safe.category || 'general'}\n  Location: ${safe.location}\n  Description: ${safe.description}`;
        // Use event_logs count as authoritative attendee count if available
        if (caps.has('control')) {
            const logCount = db.prepare('SELECT COUNT(*) as c FROM event_logs WHERE event_id = ?').get(e.id);
            const actualAttendees = logCount?.c || 0;
            if (actualAttendees > 0) {
                entry += `\n  Registered Attendees (from event logs): ${actualAttendees}`;
            } else if (safe.attendees > 0) {
                entry += `\n  Attendees (recorded): ${safe.attendees} (Male: ${safe.male_count || 0}, Female: ${safe.female_count || 0})`;
            } else {
                entry += `\n  Attendees: 0 (no registrations recorded in the system)`;
            }
            if (safe.staff_count != null) entry += `\n  Staff: ${safe.staff_count}`;
        }
        // Budget — finance tier only. Never in context for committee, admin, or youth.
        if (financeViewer && caps.has('finance') && safe.budget_allotted > 0) {
            entry += `\n  Budget Allotted: PHP ${Number(safe.budget_allotted).toLocaleString()}`;
        }
        if (caps.has('control')) {
            entry += `\n  Requirements: ${safe.requirements}\n  Contact: ${safe.contact}`;
        }
        return entry;
    }).join('\n\n');
    return `SK Events Database (Barangay Concepcion Dos):\n\n${formatted}\n\nIMPORTANT: The above data is the COMPLETE and AUTHORITATIVE record. Do NOT invent, estimate, or add ANY data not shown above (no demographics, schedules, satisfaction rates, or participant details unless explicitly listed).`;
}

// Helper: fetch all non-completed, non-archived events ordered by date ASC
function fetchNonCompletedEvents() {
    return db.prepare("SELECT * FROM events WHERE status NOT IN ('completed', 'Archived') ORDER BY date ASC").all();
}

// Helper: fetch scoped events according to user role
function fetchScopedEvents(user, nonCompletedOnly = false) {
    let frag = '1=1';
    let params = [];
    if (user && user.role === 'committee') {
        if (!user.committee) return []; // unassigned
        frag = "(committee = ? OR committee = 'general')";
        params = [user.committee];
    }
    let query = `SELECT * FROM events WHERE ${frag}`;
    if (nonCompletedOnly) {
        query += " AND status NOT IN ('completed', 'Archived')";
    }
    query += " ORDER BY date ASC";
    return db.prepare(query).all(...params);
}

// Helper: format a single event row according to viewer role (uses serializeEvent for field safety)
function formatEventForRole(e, user) {
    const caps = getViewerCaps(user, e);
    const safe = serializeEvent(e, caps);
    const isPublicUser = !caps.has('control');
    if (isPublicUser) {
        return `- ${safe.title} (${safe.status?.toUpperCase() || 'UPCOMING'})\n  Date: ${safe.date}${safe.time ? ' at ' + safe.time : ''}\n  Kind: ${safe.committee_label}\n  Location: ${safe.location || 'Barangay Concepcion Dos'}\n  Description: ${safe.description || 'SK Event'}`;
    }
    let entry = `- ${safe.title} (${safe.status?.toUpperCase()})\n  Date: ${safe.date}${safe.time ? ' at ' + safe.time : ''}\n  Committee: ${safe.committee_label}\n  Category: ${safe.category || 'general'}\n  Location: ${safe.location || 'TBD'}\n  Description: ${safe.description || ''}`.trim();
    if (safe.attendees > 0) entry += `\n  Attendees: ${safe.attendees}`;
    if (caps.has('finance') && safe.budget_allotted > 0) entry += `\n  Budget Allotted: PHP ${Number(safe.budget_allotted).toLocaleString()}`;
    entry += `\n  Requirements: ${safe.requirements || 'None'}\n  Contact: ${safe.contact || 'SK Secretariat'}`;
    return entry;
}

// Helper: format a single event row into a short summary string (AI context, finance-aware)
function formatEventShort(e, user) {
    const caps = user ? getViewerCaps(user, e) : new Set(['public']);
    const safe = serializeEvent(e, caps);
    let entry = `- ${safe.title} (${safe.status?.toUpperCase() || 'UPCOMING'})\n  Date: ${safe.date}${safe.time ? ' at ' + safe.time : ''}\n  Category: ${safe.category || 'general'}\n  Location: ${safe.location || 'TBD'}\n  Description: ${safe.description || ''}`.trim();
    if (caps.has('finance') && safe.budget_allotted > 0) entry += `\n  Budget Allotted: PHP ${Number(safe.budget_allotted).toLocaleString()}`;
    entry += `\n  Requirements: ${safe.requirements || 'None'}\n  Contact: ${safe.contact || 'SK Secretariat'}`;
    return entry;
}

// API to list events (Admin, Chairman, Secretary, Committee)
app.get('/api/events', verifyJWT, (req, res) => {
    // Youth/Guest: Never event details on any endpoint
    if (isYouth(req.authUser)) {
        return res.status(404).json({ error: 'Event details not accessible' });
    }

    if (isCommittee(req.authUser) && !req.authUser.committee) {
        res.set('X-Committee-Warning', 'unassigned');
        return res.json([]);
    }

    const { status, category, committee, needs_review } = req.query;
    const scope = eventScopeSql(req.authUser);
    let query = 'SELECT * FROM events';
    const params = [...scope.params];
    const conditions = [scope.frag];

    if (status) { conditions.push('status = ?'); params.push(status); }
    if (category) { conditions.push('category = ?'); params.push(category); }
    if (committee) { conditions.push('committee = ?'); params.push(committee); }
    if (needs_review !== undefined) { conditions.push('needs_review = ?'); params.push(parseInt(needs_review)); }

    query += ' WHERE ' + conditions.join(' AND ') + ' ORDER BY date ASC';
    const rows = db.prepare(query).all(...params);
    const serialized = rows.map(e => serializeEvent(e, getViewerCaps(req.authUser, e)));
    res.json(serialized);
});

// API to get single event details
app.get('/api/events/:id', verifyJWT, (req, res) => {
    if (isYouth(req.authUser)) {
        return res.status(404).json({ error: 'Event details not accessible' });
    }
    const { id } = req.params;
    const event = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    if (!event || !canViewEventDetails(req.authUser, event)) {
        return res.status(404).json({ error: 'Event not found' });
    }
    res.json(serializeEvent(event, getViewerCaps(req.authUser, event)));
});

// API to create a new event
app.post('/api/events', verifyElevated, (req, res) => {
    const { title, description, category, category_other_label, date, time, location, organizer, status, requirements, contact, attendees, male_count, female_count, staff_count, budget_allotted, committee } = req.body;
    if (!title || !date) return res.status(400).json({ error: 'title and date are required' });

    let eventCommittee = 'general';
    if (isCommittee(req.authUser)) {
        if (!req.authUser.committee) {
            return res.status(403).json({ error: 'Cannot create events: Committee not assigned. Contact administrator.' });
        }
        eventCommittee = req.authUser.committee; // Auto-tagged with own committee
    } else {
        // Admin or Chairman
        eventCommittee = committee || 'general';
        try {
            validateEventCommittee(eventCommittee);
        } catch (valErr) {
            return res.status(400).json({ error: valErr.message });
        }
    }

    const stmt = db.prepare('INSERT INTO events (title, description, category, category_other_label, committee, date, time, location, organizer, status, requirements, contact, attendees, male_count, female_count, staff_count, budget_allotted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const result = stmt.run(
        title, description || '', category || 'general', category_other_label || null, eventCommittee, date, time || '',
        location || '', organizer || '', status || 'upcoming', requirements || '', contact || '',
        parseInt(attendees) || 0, parseInt(male_count) || 0, parseInt(female_count) || 0,
        staff_count != null && staff_count !== '' ? parseInt(staff_count) : null,
        canWriteBudget(req.authUser) ? (parseFloat(budget_allotted) || 0) : 0
    );
    const actor = req.authUser.full_name || 'Admin';
    const role  = req.authUser.role || 'admin';
    writeLog(actor, role, 'create_event', title, `Created event ID ${result.lastInsertRowid} (Committee: ${eventCommittee})`, req.ip);
    res.json({ id: result.lastInsertRowid, message: 'Event created.', committee: eventCommittee });
    scheduleSnapshot();
});

// API to update an event
app.patch('/api/events/:id', verifyElevated, (req, res) => {
    const { id } = req.params;
    const targetEvent = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    if (!targetEvent) return res.status(404).json({ error: 'Event not found' });

    if (!canMutateEvent(req.authUser, targetEvent)) {
        return res.status(403).json({ error: 'Forbidden: Cannot edit events outside your committee.' });
    }

    const fields = req.body;
    const allowed = ['title','description','category','category_other_label','date','time','location','organizer','status','requirements','contact','attendees','male_count','female_count','staff_count'];
    // Budget fields — finance tier only (chairman + secretary). Committee users cannot write budget (D3).
    if (canWriteBudget(req.authUser)) {
        allowed.push('budget_allotted');
    }
    if (isAdmin(req.authUser) || isChairman(req.authUser)) {
        allowed.push('committee');
        if (fields.committee) {
            try {
                validateEventCommittee(fields.committee);
            } catch (valErr) {
                return res.status(400).json({ error: valErr.message });
            }
        }
    }
    const updates = Object.keys(fields).filter(k => allowed.includes(k));
    if (updates.length === 0) return res.status(400).json({ error: 'No valid fields to update' });
    const set = updates.map(k => `${k} = ?`).join(', ');
    const vals = updates.map(k => fields[k]);
    db.prepare(`UPDATE events SET ${set} WHERE id = ?`).run(...vals, id);
    const actor = req.authUser.full_name || 'Admin';
    const role  = req.authUser.role || 'admin';
    writeLog(actor, role, 'update_event', `Event ID ${id}`, `Updated fields: ${updates.join(', ')}`, req.ip);
    res.json({ success: true });
    scheduleSnapshot();
});

// API to assign / delegate an event to a committee (Chairman & Admin only)
app.patch('/api/events/:id/assign-committee', verifyElevated, (req, res) => {
    if (!canAssignCommittee(req.authUser)) {
        return res.status(403).json({ error: 'Forbidden: Only the Chairman or Administrator can delegate events to a committee.' });
    }
    const { id } = req.params;
    const { committee } = req.body;
    if (!committee) {
        return res.status(400).json({ error: 'Target committee is required.' });
    }
    try {
        validateEventCommittee(committee);
    } catch (valErr) {
        return res.status(400).json({ error: valErr.message });
    }
    if (committee === 'unassigned') {
        return res.status(400).json({ error: 'Cannot delegate an event to "unassigned". Choose a specific committee or General.' });
    }
    const targetEvent = db.prepare('SELECT id, title, committee FROM events WHERE id = ?').get(id);
    if (!targetEvent) return res.status(404).json({ error: 'Event not found.' });

    db.prepare('UPDATE events SET committee = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(committee, id);
    const actor = req.authUser.full_name || 'Admin';
    const role  = req.authUser.role || 'admin';
    writeLog(actor, role, 'assign_event_committee', `Event ID ${id}`, `Delegated from ${targetEvent.committee} to ${committeeLabel(committee)}`, req.ip);
    res.json({ success: true, committee, message: `Event delegated to ${committeeLabel(committee)}.` });
    scheduleSnapshot();
});

// ---------------------------------------------------------------------------
// PUBLIC EVENTS — No authentication required. Returns public tier fields only.
// Used by the /publicevents page at askyouth.online/publicevents (Defense Revision #2)
// ---------------------------------------------------------------------------
app.get('/api/public/events', (req, res) => {
    try {
        const { committee, status } = req.query;
        let query = "SELECT * FROM events WHERE committee != 'unassigned'";
        const params = [];
        if (committee) { query += ' AND committee = ?'; params.push(committee); }
        if (status) { query += ' AND status = ?'; params.push(status); }
        query += ' ORDER BY date ASC';
        const rows = db.prepare(query).all(...params);
        const publicCaps = new Set(['public']);
        res.json(rows.map(e => serializeEvent(e, publicCaps)));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/public/events/:id', (req, res) => {
    try {
        const event = db.prepare("SELECT * FROM events WHERE id = ? AND committee != 'unassigned'").get(req.params.id);
        if (!event) return res.status(404).json({ error: 'Event not found.' });
        const publicCaps = new Set(['public']);
        res.json(serializeEvent(event, publicCaps));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ---------------------------------------------------------------------------
// EVENT FEEDBACK — Per-event comments and suggestions (Defense Revision #3)
// GET  /api/public/events/:id/feedback   — Public read (no auth required)
// POST /api/public/events/:id/feedback   — Requires JWT (guest or user)
// DELETE /api/event-feedback/:id         — Moderation (committee own / chairman all)
// ---------------------------------------------------------------------------
app.get('/api/public/events/:id/feedback', (req, res) => {
    try {
        const { id } = req.params;
        const rows = db.prepare(
            'SELECT id, event_id, display_name, role_hint, content, parent_id, created_at FROM event_feedback WHERE event_id = ? AND is_moderated = 0 ORDER BY created_at ASC'
        ).all(id);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/public/events/:id/feedback', verifyJWT, (req, res) => {
    try {
        const { id } = req.params;
        const { display_name, content, parent_id } = req.body;
        if (!content || !content.trim()) return res.status(400).json({ error: 'content is required.' });

        // display_name: required for guests, default to full_name for logged-in users
        const name = (display_name || req.authUser?.full_name || '').trim();
        if (!name) return res.status(400).json({ error: 'display_name is required.' });

        const event = db.prepare("SELECT id, committee FROM events WHERE id = ?").get(id);
        if (!event) return res.status(404).json({ error: 'Event not found.' });

        const role_hint = req.authUser?.role || 'youth';
        const result = db.prepare(
            'INSERT INTO event_feedback (event_id, display_name, role_hint, content, parent_id) VALUES (?, ?, ?, ?, ?)'
        ).run(id, name, role_hint, content.trim(), parent_id || null);

        writeLog(name, role_hint, 'post_event_feedback', `Event ID ${id}`, `Posted feedback ID ${result.lastInsertRowid}`, req.ip);
        res.json({ id: result.lastInsertRowid, success: true });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/event-feedback/:id', verifyJWT, (req, res) => {
    try {
        const { id } = req.params;
        const user = req.authUser;

        // Only committee (own events), chairman (all), secretary (all), admin (all) can moderate
        if (!isElevated(user)) {
            return res.status(403).json({ error: 'Forbidden: moderation requires elevated access.' });
        }

        const feedback = db.prepare('SELECT ef.*, e.committee as event_committee FROM event_feedback ef JOIN events e ON ef.event_id = e.id WHERE ef.id = ?').get(id);
        if (!feedback) return res.status(404).json({ error: 'Feedback not found.' });

        // Committee users can only moderate feedback on their own committee events
        if (isCommittee(user) && feedback.event_committee !== user.committee) {
            return res.status(403).json({ error: 'Forbidden: you can only moderate feedback on your own committee events.' });
        }

        const moderator = user.full_name || user.username;
        db.prepare('UPDATE event_feedback SET is_moderated = 1, moderated_by = ? WHERE id = ?').run(moderator, id);
        writeLog(moderator, user.role, 'moderate_feedback', `Feedback ID ${id}`, 'Hidden by moderator', req.ip);
        res.json({ success: true });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// API to delete an event
app.delete('/api/events/:id', verifyElevated, (req, res) => {
    const { id } = req.params;
    const targetEvent = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
    if (!targetEvent) return res.status(404).json({ error: 'Event not found' });

    if (!canMutateEvent(req.authUser, targetEvent)) {
        return res.status(403).json({ error: 'Forbidden: Cannot delete events outside your committee.' });
    }

    db.prepare('DELETE FROM events WHERE id = ?').run(id);
    const actor = req.authUser.full_name || 'Admin';
    const role  = req.authUser.role || 'admin';
    writeLog(actor, role, 'delete_event', targetEvent.title || `ID ${id}`, 'Deleted event record', req.ip);
    res.json({ success: true });
    scheduleSnapshot();
});

// --- QR Attendance API Routes ---

// Generate QR Code for an Event
app.get('/api/events/:id/qr', verifyElevated, async (req, res) => {
    const { id } = req.params;
    try {
        const event = db.prepare('SELECT id, title, committee, qr_token FROM events WHERE id = ?').get(id);
        if (!event || !canViewEventDetails(req.authUser, event)) {
            return res.status(404).json({ error: 'Event not found' });
        }
        
        // Deep link payload
        const payload = `https://askyouth.online/?scan=${event.id}${event.qr_token ? `&t=${event.qr_token}` : ''}`;
        const qrBuffer = await QRCode.toBuffer(payload, { width: 400, margin: 2, color: { dark: '#111827', light: '#FFFFFF' } });
        
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.send(qrBuffer);
    } catch (err) {
        console.error('[QR Generation Error]', err);
        res.status(500).json({ error: 'Failed to generate QR code' });
    }
});

// Scan Event QR to record attendance
app.post('/api/events/scan', (req, res) => {
    const { eventId, t, first_name, mi, last_name, suffix, gender, address } = req.body;
    if (!eventId) return res.status(400).json({ error: 'Missing Event ID' });

    let decoded = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
        try {
            const token = authHeader.split(' ')[1];
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (err) {
            // Will fallback to guest validation via 't' token
        }
    }

    try {
        const event = db.prepare('SELECT status, qr_token FROM events WHERE id = ?').get(eventId);
        if (!event) return res.status(404).json({ error: 'Event not found' });
        if (event.status === 'completed') return res.status(400).json({ error: 'This event has already ended.' });

        // Authenticate via JWT or QR token 't'
        if (!decoded) {
            if (!t || (event.qr_token && event.qr_token !== t)) {
                return res.status(401).json({ error: 'Invalid token. Please log in again or scan a valid QR code.' });
            }
        } else {
            if (event.qr_token && t && event.qr_token !== t) {
                return res.status(403).json({ error: 'Invalid or expired QR code.' });
            }
        }

        if (!decoded || decoded.isGuest || !decoded.id) {
            // Guest/Youth Flow
            if (!first_name || !last_name) {
                return res.status(400).json({ error: 'Name is required for guest attendance.' });
            }
            
            // Check if user already scanned by exact name
            const existing = db.prepare('SELECT id, timestamp FROM event_logs WHERE event_id = ? AND LOWER(first_name) = ? AND LOWER(last_name) = ?').get(eventId, first_name.toLowerCase(), last_name.toLowerCase());
            if (existing) {
                return res.json({ status: 'duplicate', message: 'You have already recorded your attendance for this event.', timestamp: existing.timestamp });
            }

            // Record attendance for guest
            const stmt = db.prepare('INSERT INTO event_logs (event_id, first_name, mi, last_name, suffix, gender, address, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
            stmt.run(eventId, first_name, mi || null, last_name, suffix || null, gender || null, address || null, 'attended');
        } else {
            // Registered User Flow
            const userId = decoded.id;
            const existing = db.prepare('SELECT id, timestamp FROM event_logs WHERE event_id = ? AND user_id = ?').get(eventId, userId);
            if (existing) {
                return res.json({ status: 'duplicate', message: 'You have already recorded your attendance for this event.', timestamp: existing.timestamp });
            }

            // Record attendance for registered user
            const stmt = db.prepare('INSERT INTO event_logs (event_id, user_id, status) VALUES (?, ?, ?)');
            stmt.run(eventId, userId, 'attended');
        }
        
        // Update attendees count
        db.prepare('UPDATE events SET attendees = attendees + 1 WHERE id = ?').run(eventId);

        res.json({
            status: 'success',
            message: 'Attendance recorded successfully!',
            notice: eventNotice(event)
        });
        scheduleSnapshot();
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Get Event Logs (Admin/Chairman/Committee)
app.get('/api/events/:id/logs', verifyElevated, (req, res) => {
    const { id } = req.params;
    try {
        const event = db.prepare('SELECT id, committee FROM events WHERE id = ?').get(id);
        if (!event || !canViewEventDetails(req.authUser, event)) {
            return res.status(404).json({ error: 'Event not found' });
        }

        const logs = db.prepare(`
            SELECT el.id, el.timestamp, el.status, 
                   COALESCE(u.full_name, el.first_name || ' ' || COALESCE(el.mi || ' ', '') || el.last_name || COALESCE(' ' || el.suffix, '')) as userName,
                   COALESCE(u.username, 'Guest') as username,
                   el.gender, el.address
            FROM event_logs el
            LEFT JOIN users u ON el.user_id = u.id
            WHERE el.event_id = ?
            ORDER BY el.timestamp DESC
        `).all(id);
        res.json(logs);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Refresh QR Code
app.post('/api/events/:id/refresh-qr', verifyElevated, (req, res) => {
    const { id } = req.params;
    const { admin_token } = req.body;

    if (!admin_token || admin_token !== process.env.ADMIN_CREATION_TOKEN) {
        return res.status(403).json({ error: 'Unauthorized: Invalid Admin Token.' });
    }

    try {
        const event = db.prepare('SELECT id, committee, qr_rotated_at FROM events WHERE id = ?').get(id);
        if (!event) return res.status(404).json({ error: 'Event not found' });

        if (!canMutateEvent(req.authUser, event)) {
            return res.status(403).json({ error: 'Forbidden: Cannot refresh QR for events outside your committee.' });
        }

        // Get current date in SGT
        const sgtFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit' });
        const currentDateSGT = sgtFormatter.format(new Date());

        if (event.qr_rotated_at === currentDateSGT) {
            return res.status(429).json({ error: 'QR Code can only be refreshed once per day.' });
        }

        const crypto = require('crypto');
        const newToken = crypto.randomBytes(8).toString('hex');

        db.prepare('UPDATE events SET qr_token = ?, qr_rotated_at = ? WHERE id = ?').run(newToken, currentDateSGT, id);
        
        res.json({ success: true, message: 'QR Code refreshed successfully.' });
    } catch (err) {
        res.status(500).json({ error: 'Database error while refreshing QR' });
    }
});

// ---------------------------------------------------------------------------
// Event Document Parser — keyword extraction via Python + Qwen AI fallback
// ---------------------------------------------------------------------------
app.post('/api/events/parse-document', upload.single('file'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });

        const { buffer, mimetype, originalname } = req.file;
        console.log(`[ParseDoc] Received ${originalname} (${mimetype}, ${buffer.length} bytes)`);

        // Step 1: Forward to Python keyword scanner
        const FormData = (await import('form-data')).default;
        const form = new FormData();
        form.append('file', buffer, { filename: originalname || 'upload', contentType: mimetype });
        const pyRes = await axios.post(`${PYTHON_SERVICE_URL}/parse-event-document`, form, {
            headers: form.getHeaders(),
            timeout: 120000,
            maxContentLength: Infinity,
            maxBodyLength: Infinity,
        });
        const pyResult = pyRes.data;
        console.log(`[ParseDoc] Python returned ${Object.keys(pyResult.extracted || {}).length} fields, needs_ai=${pyResult.needs_ai}`);

        let merged = { ...pyResult.extracted };
        let source = {};
        for (const key of Object.keys(pyResult.extracted)) {
            source[key] = 'keyword';
        }

        // Step 2: If needs_ai, call Cloud AI for low-confidence field extraction
        if (pyResult.needs_ai) {
            const lowConfFields = [];
            const allFields = ['title', 'date', 'time', 'location', 'organizer', 'category',
                               'attendees', 'male_count', 'female_count', 'staff_count',
                               'budget_allotted', 'description'];
            for (const f of allFields) {
                if ((pyResult.confidence[f] || 0) < 0.6) lowConfFields.push(f);
            }

            if (lowConfFields.length > 0) {
                console.log(`[ParseDoc] Invoking AI for fields: ${lowConfFields.join(', ')}`);
                const rawTextSlice = (pyResult.raw_text || '').slice(0, 3000);
                const extractPrompt = `The following document text was extracted from an uploaded event file. Extract ONLY the fields listed below and return them as a single valid JSON object. Use null for any field you cannot find. Do not explain.\nFields needed: ${lowConfFields.join(', ')}\nDocument text:\n"""${rawTextSlice}"""\nRespond with ONLY the JSON object.`;

                try {
                    const { text: aiReply } = await generateResponse(
                        'You are a structured data extractor. Return ONLY valid JSON. No explanation.',
                        extractPrompt,
                        [],
                        { temperature: 0.1, maxTokens: 512 }
                    );
                    console.log('[ParseDoc] AI raw reply:', String(aiReply).slice(0, 300));

                    // Parse JSON from AI reply
                    const jsonMatch = String(aiReply).match(/\{[\s\S]*\}/);
                    if (jsonMatch) {
                        const aiFields = JSON.parse(jsonMatch[0]);
                        for (const f of lowConfFields) {
                            if (aiFields[f] !== undefined && aiFields[f] !== null) {
                                // Keyword wins if confidence >= 0.6, else use AI
                                if ((pyResult.confidence[f] || 0) < 0.6) {
                                    merged[f] = aiFields[f];
                                    source[f] = 'ai';
                                }
                            }
                        }
                    }
                } catch (aiErr) {
                    console.error('[ParseDoc] AI extraction failed:', aiErr.message);
                    // Continue with keyword-only results
                }
            }
        }

        if (!canReadBudget(req.authUser)) {
            delete merged.budget_allotted;
            delete source.budget_allotted;
        }

        res.json({
            extracted: merged,
            confidence: pyResult.confidence,
            source,
            raw_text_preview: (pyResult.raw_text || '').slice(0, 300),
        });
    } catch (err) {
        console.error('[ParseDoc] Route error:', err.message);
        res.status(500).json({ error: err.message || 'Document parsing failed.' });
    }
});

// ---------------------------------------------------------------------------
// OCR proxy — sends raw file buffer to Python AI Layer's /ocr endpoint
// ---------------------------------------------------------------------------
async function ocrViaPhython(buffer, mimeType, originalName) {
    const FormData = (await import('form-data')).default;
    const form = new FormData();
    form.append('file', buffer, { filename: originalName || 'upload', contentType: mimeType });
    const res = await axios.post(`${PYTHON_SERVICE_URL}/ocr`, form, {
        headers: form.getHeaders(),
        timeout: 60000,
        maxContentLength: Infinity,
        maxBodyLength: Infinity,
    });
    const text = res.data.extracted_text || '';
    console.log(`[OCR] Extracted ${text.length} chars from ${originalName} (${res.data.pages} page(s))`);
    return text;
}

// Enhanced text extraction — preserves tables and supports multiple text-based formats
async function extractTextFromFile(buffer, mimeType, originalName) {
    const ext = path.extname(originalName || '').toLowerCase();

    // Image files — go straight to OCR (Python AI Layer)
    const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/tiff', 'image/webp', 'image/bmp']);
    const IMAGE_EXTS  = new Set(['.jpg', '.jpeg', '.png', '.tiff', '.tif', '.webp', '.bmp']);
    if (IMAGE_MIMES.has(mimeType) || IMAGE_EXTS.has(ext)) {
        return await ocrViaPhython(buffer, mimeType || 'image/png', originalName);
    }

    // PDF
    if (mimeType === 'application/pdf') {
        const data = await pdfParse(buffer);
        const text = data.text;
        // If pdf-parse returns empty/near-empty text, try OCR fallback (scanned PDF)
        if (text.trim().length < 20) {
            console.log('[OCR] PDF appears to be scanned (no selectable text). Attempting OCR...');
            try {
                return await ocrViaPhython(buffer, 'application/pdf', originalName);
            } catch (ocrErr) {
                console.warn('[OCR] Fallback failed:', ocrErr.message);
                return text; // return whatever pdf-parse got
            }
        }
        return text;
    }

    // DOCX — convert to HTML first so table rows/cells are readable, then strip tags
    if (
        mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
        ext === '.docx'
    ) {
        const result = await mammoth.convertToHtml({ buffer });
        // Convert <tr> to newlines and <td>/<th> to tab-separated columns, then strip remaining tags
        const readable = result.value
            .replace(/<\/tr>/gi, '\n')
            .replace(/<\/td>|<\/th>/gi, '\t')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/\t\n/g, '\n')   // tidy trailing tabs before newlines
            .replace(/\n{3,}/g, '\n\n') // collapse excess blank lines
            .trim();
        return readable;
    }

    // Plain text, Markdown, CSV — direct UTF-8 decode
    if (
        mimeType.startsWith('text/') ||
        ['.txt', '.md', '.markdown', '.csv'].includes(ext)
    ) {
        return buffer.toString('utf8');
    }

    // Fallback: try UTF-8 for octet-stream if extension is recognisable text
    if (mimeType === 'application/octet-stream' && ['.txt', '.md', '.markdown', '.csv'].includes(ext)) {
        return buffer.toString('utf8');
    }

    throw new Error(`Unsupported file type: ${mimeType} (${ext || 'no extension'})`);
}

let contextSize = 100000;

vectorStore.init()
    .then(async () => {
        console.log('[VectorStore] Persistent index ready.');
        
        // Auto-seed Global Admin Knowledge Base on startup if missing
        try {
            const hasAdminChunks = Array.from(vectorStore.metadata.values())
                .some(c => c.conversationId === 'global_admin');
            
            if (!hasAdminChunks) {
                console.log('[VectorStore] Global admin knowledge missing. Auto-seeding...');
                const kbPath = path.join(__dirname, '..', 'knowledge_base', 'abyip', 'abyip_2025_chunks.json');
                if (fs.existsSync(kbPath)) {
                    const data = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
                    if (Array.isArray(data)) {
                        const chunksToInsert = data.map((text, index) => ({
                            text: text,
                            documentName: 'abyip_2025',
                            chunkIdx: index,
                            conversationId: 'global_admin'
                        }));
                        await vectorStore.addChunks(chunksToInsert);
                        console.log('[VectorStore] Auto-seeding complete.');
                    }
                } else {
                    console.warn('[VectorStore] Auto-seed failed: abyip_2025_chunks.json not found at', kbPath);
                }
            }
        } catch (seedErr) {
            console.error('[VectorStore] Auto-seed error:', seedErr);
        }

        // Auto-seed FAQ to Global Public Knowledge Base
        try {
            const hasFaqChunks = Array.from(vectorStore.metadata.values())
                .some(c => c.conversationId === 'global_public');
            
            if (!hasFaqChunks) {
                console.log('[VectorStore] FAQ knowledge missing. Auto-seeding...');
                const faqRows = db.prepare("SELECT * FROM faq_entries WHERE status='published'").all();
                if (faqRows.length > 0) {
                    const faqChunks = faqRows.map(r => ({
                        text: `Q: ${r.question}\nA: ${r.answer}`,
                        documentName: 'FAQ Database',
                        chunkIdx: r.id,
                        conversationId: 'global_public'
                    }));
                    await vectorStore.addChunks(faqChunks);
                    console.log(`[VectorStore] FAQ auto-seeding complete (${faqChunks.length} chunks).`);
                }
            }
        } catch (faqErr) {
            console.error('[VectorStore] FAQ Auto-seed error:', faqErr);
        }
        // Push a boot-time snapshot after all seeding is complete.
        // This guarantees at least one snapshot exists in Supabase after every
        // successful boot — even if no user writes occur in this session.
        scheduleSnapshot();
    })
    .catch(err => console.error('[VectorStore] Init error:', err));

// ---------------------------------------------------------------------------
// Python AI Layer health check — runs at startup, logs warning if unavailable.
// The Node.js backend continues to work even if the Python service is down;
// all Python feature calls have individual try/catch fallbacks.
// ---------------------------------------------------------------------------
async function checkPythonService() {
    try {
        const res = await axios.get(`${PYTHON_SERVICE_URL}/health`, { timeout: 3000 });
        console.log(`[Python AI] Service is UP at ${PYTHON_SERVICE_URL}:`, JSON.stringify(res.data));
    } catch (err) {
        logAI('warn', 'Python AI', `Service at ${PYTHON_SERVICE_URL} is UNREACHABLE (${err.message}). Python features will degrade to fallbacks.`);
    }
}
// Delay the health check so Python models have time to load (~15-20s for all 3 models)
setTimeout(() => checkPythonService(), 30000);

async function refreshPythonToolsStatus() {
    try {
        await axios.get(ROUTER_URL.replace('/route', '/services'), { timeout: 2500 });
        if (!pythonToolsOnline) console.log('[Python Tools] Microservices router is UP (ports 5000–5008).');
        pythonToolsOnline = true;
    } catch {
        if (pythonToolsOnline) console.warn('[Python Tools] Microservices router unreachable — tools disabled for prompts.');
        pythonToolsOnline = false;
    }
}
setTimeout(refreshPythonToolsStatus, 8000);
setInterval(refreshPythonToolsStatus, 45_000);

// ---------------------------------------------------------------------------
// Fused retrieval helper — Vector RAG + SQL events
// Called by both /api/chat and /api/chat/stream so the logic stays DRY.
// Returns: { finalUserPrompt, eventContext, retrievedChunks }
// ---------------------------------------------------------------------------

// Semantic Gatekeeper: returns true if the query is clearly casual/trivial and
// does NOT warrant a vector search. Keeps RAG sources out of greetings/tests.
function isCasualQuery(query) {
    const q = query.trim().toLowerCase();
    // Known casual triggers (exact or prefix match)
    const casualPhrases = [
        'hi', 'hello', 'hey', 'kamusta', 'kumusta', 'test', 'testing',
        'testing testing', 'anyone there', 'anyone there?', 'hello?',
        'hi there', 'good morning', 'good afternoon', 'good evening',
        'magandang umaga', 'magandang hapon', 'magandang gabi'
    ];
    if (casualPhrases.includes(q)) return true;
    // Short query with no SK-specific keywords
    const skKeywords = /\b(sk|youth|barangay|sangguniang|kabataan|concepcion|marikina|program|event|budget|scholarship|form|document|resolution|fund|ordinance|record|report|minutes|meeting|official|service|application|request|complaint|certificate|clearance)\b/i;
    if (q.length < 20 && !skKeywords.test(q)) return true;
    return false;
}

// GLOBAL_SCOPES: defines which conversationId scopes bypass thread isolation and who can see them.
// global_admin  — admin-tier institutional knowledge (ABYIP, SK procedures), committee+ only
// global_public — public FAQ content, all roles including youth/guest
const GLOBAL_SCOPES = {
    global_admin: { allowedRoles: ['committee', 'chairman', 'system_admin'] },
    global_public: { allowedRoles: null } // null = all roles
};

// Track seen conversation IDs for the one-time notification nudge (Task 4.3)
const _seenConversations = new Set();

async function buildRagContext(currentQuery, documentsData, conversationId = null, activeRole = 'youth', sendEvent = null, clientDateString = null, user = null, history = []) {
    let retrievedChunks  = [];
    let finalUserPrompt  = currentQuery;

    // --- Fix 1: Deterministic Language Override ---
    // Instead of relying on unreliable Python detection or letting the LLM guess,
    // we use a hard keyword check to explicitly instruct the model.
    let languageFlag = '';
    const TAGALOG_MARKERS = ["po", "opo", "kumusta", "paano", "mga", "ang", "ng", "sa", "salamat", "magandang", "ako", "ikaw", "ito", "yan", "hindi", "oo"];
    const hasTagalog = TAGALOG_MARKERS.some(marker => new RegExp(`\\b${marker}\\b`, 'i').test(currentQuery));
    
    if (hasTagalog) {
        languageFlag = '\n\n[Language instruction: The user is writing in Filipino/Tagalog. Respond in the same language unless they switch.]';
        console.log(`[aSK Youth] Language deterministic check: Filipino marker found.`);
    } else {
        languageFlag = '\n\n[Language instruction: You MUST respond in English for this turn. Do not use Tagalog unless the user explicitly used Tagalog keywords in this exact message.]';
        console.log(`[aSK Youth] Language deterministic check: No Filipino markers. Forcing English.`);
    }

    // 0. Persist newly uploaded documents into the thread-scoped store
    if (documentsData.length > 0 && conversationId) {
        if (!threadDocuments.has(conversationId)) threadDocuments.set(conversationId, []);
        const store = threadDocuments.get(conversationId);
        for (const doc of documentsData) {
            // Avoid duplicates if the same file is re-uploaded
            if (!store.find(d => d.documentName === doc.documentName)) {
                store.push({ documentName: doc.documentName, documentText: doc.documentText });
            }
        }
        console.log(`[ThreadDocs] Stored ${documentsData.length} doc(s) for thread ${conversationId} (total: ${store.length})`);
    }

    // --- Python AI Layer: Document Summarization (Feature 3) ---
    // If total uploaded text is long, get an auto-summary and prepend it as a high-priority chunk
    if (documentsData.length > 0) {
        const combinedText = documentsData.map(d => d.documentText).join('\n\n');
        if (combinedText.length > 3000) {
            try {
                if (sendEvent) sendEvent({ type: 'phase', phase: 'INDEXING_DOCUMENTS', message: 'Generating document summary...' });
                const sumRes = await axios.post(`${PYTHON_SERVICE_URL}/summarize`, {
                    text: combinedText.slice(0, 10000), // cap input to avoid overwhelming the model
                    max_length: 200
                }, { timeout: 15000 });
                if (sumRes.data.summary) {
                    console.log(`[Python AI] Auto-summary generated (${sumRes.data.summary.length} chars) for ${documentsData.length} doc(s).`);
                    // Prepend as a synthetic document so it gets indexed and ranks high
                    documentsData.unshift({
                        documentText: '[DOCUMENT SUMMARY]: ' + sumRes.data.summary,
                        documentName: 'Auto-Summary'
                    });
                }
            } catch (err) {
                console.warn('[Python AI] Summarization unavailable:', err.message);
            }
        }
    }

    // 1. Index any newly uploaded document chunks into the persistent store
    if (documentsData.length > 0) {
        if (sendEvent) sendEvent({ type: 'phase', phase: 'INDEXING_DOCUMENTS', message: 'Embedding document chunks...' });
        const allChunks = [];
        for (const doc of documentsData) {
            const chunks = chunkText(doc.documentText);
            console.log(`[RAG] "${doc.documentName}": ${chunks.length} chunk(s)`);
            chunks.forEach((chunk, ci) =>
                allChunks.push({ text: chunk, documentName: doc.documentName, chunkIdx: ci, conversationId })
            );
        }
        await vectorStore.addChunks(allChunks);
    }

    // 1b. Collect previously uploaded documents for this thread (thread-scoped memory)
    const storedDocs = conversationId ? (threadDocuments.get(conversationId) || []) : [];

    // 2. Semantic search — gated by query router to skip trivial/casual prompts
    // --- Python AI Layer: Intent Classification (Feature 1) ---
    // Only call if NOT a trivially casual query (saves a round-trip)
    const isCasual = isCasualQuery(currentQuery);
    let intentMode = isCasual ? 'A' : null;
    if (!isCasual) {
        try {
            const intentRes = await axios.post(`${PYTHON_SERVICE_URL}/classify-intent`, { text: currentQuery }, { timeout: 5000 });
            intentMode = intentRes.data.intent_mode || 'A';
            console.log(`[Python AI] Intent classified: Mode ${intentMode} (confidence: ${intentRes.data.confidence})`);
        } catch (err) {
            intentMode = 'A'; // Default fallback
            console.warn('[Python AI] Intent classification unavailable:', err.message);
        }
    }

    const skipVectorSearch = isCasual && documentsData.length === 0 && storedDocs.length === 0;
    if (skipVectorSearch) {
        logAI('info', 'RAG', 'Gatekeeper: casual/short query — skipping vector search.');
    } else if (vectorStore.hasChunks()) {
        const queryVec  = await embed(currentQuery);
        const rawRanked = await vectorStore.search(queryVec, TOP_K);

        // Thread isolation: admit chunk if it belongs to current conversation,
        // OR its conversationId is a GLOBAL_SCOPE key visible to the active role.
        const MIN_SIMILARITY = 0.20;
        const ranked = rawRanked
            .filter(r => {
                if (!conversationId || r.conversationId === conversationId) return true;
                const scope = GLOBAL_SCOPES[r.conversationId];
                if (!scope) return false;
                if (scope.allowedRoles === null) return true; // public scope
                return scope.allowedRoles.includes(activeRole);
            })
            .filter(r => r.score >= MIN_SIMILARITY);

        if (rawRanked.length !== ranked.length) {
            const dropped = rawRanked.length - ranked.length;
            console.log(`[RAG] Filtered out ${dropped} chunk(s) (wrong thread or below ${MIN_SIMILARITY} similarity).`);
        }

        if (ranked.length > 0) {
            retrievedChunks = ranked.map(r => ({
                source:      r.documentName,
                chunkIdx:    r.chunkIdx,
                score:       Math.round(r.score * 1000) / 1000,
                textSnippet: r.text.slice(0, 300)
            }));
            console.log('[RAG] Top chunks:', retrievedChunks
                .map(c => `${c.source}[${c.chunkIdx}]=${c.score}`).join(' | '));

            const ragBlocks    = ranked.map((c, i) =>
                `<chunk id="${i + 1}" source="${c.documentName}">
${c.text}
</chunk>`
            ).join('\n\n');
            const uploadedNote = documentsData.length > 0
                ? `Uploaded file(s): ${documentsData.map(d => `"${d.documentName}"`).join(', ')}. `
                : '';
            finalUserPrompt = `[RAG DOCUMENT RETRIEVAL]\n${uploadedNote}The ${ranked.length} most relevant passage(s) were retrieved by semantic similarity and are shown inside <chunk> tags. Answer ONLY from these passages. Do NOT invent content not present in them. Do NOT call a file "PDF" unless its name ends in .pdf.\n\n${ragBlocks}\n\nUser question: ${currentQuery}\n\nYour answer MUST be grounded solely in the retrieved passages above.`;
        }
    }

    // 2b. Re-inject full thread-stored document text when no high-scoring chunks were
    //     found but the thread has previously uploaded documents. This ensures the AI
    //     never loses access to uploaded content.
    if (retrievedChunks.length === 0 && storedDocs.length > 0) {
        const docBlocks = storedDocs.map((d, i) =>
            `<document id="${i + 1}" name="${d.documentName}">\n${d.documentText.slice(0, 6000)}\n</document>`
        ).join('\n\n');
        console.log(`[ThreadDocs] Re-injecting ${storedDocs.length} stored doc(s) into context for thread ${conversationId}`);
        finalUserPrompt = `[THREAD DOCUMENT CONTEXT]\nThe user has previously uploaded ${storedDocs.length} document(s) in this conversation: ${storedDocs.map(d => `"${d.documentName}"`).join(', ')}. Their full text is provided below.\n\n${docBlocks}\n\nUser question: ${currentQuery}\n\nAnswer using the document content above when relevant.`;
    }

    // 3. SQL events fusion — always run alongside vector search
    let eventContext = '';
    if (isEventQuery(currentQuery)) {
        // Determine if the query is asking about upcoming/future/active events specifically
        const isAskingFuture = /(upcoming|next|schedule|what.*happening|mayroon|anong|kelan|happen|future|this month|this year|naka.?schedule|susunod|darating|nalalapit|gaganapin|january|february|march|april|may|june|july|august|september|october|november|december)/i.test(currentQuery);

        // Extract specific month from query (e.g. "july 2026", "events in june")
        const MONTHS = ['january','february','march','april','may','june','july','august','september','october','november','december'];
        const monthMatch = currentQuery.toLowerCase().match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i);
        const requestedMonth = monthMatch ? monthMatch[1].toLowerCase() : null;
        const yearMatch = currentQuery.match(/\b(202\d)\b/);
        const requestedYear = yearMatch ? parseInt(yearMatch[1]) : null;

        // Core fix: fetch events scoped to user permissions
        const allNonCompleted = fetchScopedEvents(user, true);

        let dbData = null;
        const isPublicUser = isYouth(user);

        // Filter returned rows by month/year if user specified one
        if (requestedMonth) {
            const monthNum = String(MONTHS.indexOf(requestedMonth) + 1).padStart(2, '0');
            const monthRows = allNonCompleted.filter(e => {
                const datePart = String(e.date || '');
                const matchesMonth = datePart.split('-')[1] === monthNum;
                const matchesYear = !requestedYear || datePart.startsWith(String(requestedYear));
                return matchesMonth && matchesYear;
            });

            const monthLabel = requestedMonth.charAt(0).toUpperCase() + requestedMonth.slice(1);
            const yearLabel  = requestedYear ? ` ${requestedYear}` : '';

            if (monthRows.length > 0) {
                const formatted = monthRows.map(e => formatEventForRole(e, user)).join('\n\n');
                dbData = `SK Events Database — ${monthLabel}${yearLabel} (Barangay Concepcion Dos):\n\n${formatted}\n\nIMPORTANT: The above is ALL events for ${monthLabel}${yearLabel}. Do NOT add, invent, or mention any event not listed above.`;
            } else {
                // Month has zero matching events — compute nearest non-completed event as explicit fallback.
                // Use clientDateString as "today" if provided; otherwise fall back to server time.
                const todayStr = clientDateString
                    ? clientDateString.split('T')[0].split(',')[0].trim() // accept ISO or human-readable
                    : new Date(Date.now() + 8 * 3600 * 1000).toISOString().split('T')[0]; // SGT fallback

                // Find nearest upcoming event by date proximity to today
                const nearestEvent = allNonCompleted
                    .filter(e => e.date) // skip rows with no date
                    .sort((a, b) => {
                        // prefer future events; among those, take earliest. Past non-completed come after.
                        const aFuture = a.date >= todayStr;
                        const bFuture = b.date >= todayStr;
                        if (aFuture && !bFuture) return -1;
                        if (!aFuture && bFuture) return 1;
                        // both future: ascending; both past: descending (most recent first)
                        return aFuture ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date);
                    })[0] || null;

                const nearestSummary = nearestEvent
                    ? `Closest non-completed event: "${nearestEvent.title}" on ${nearestEvent.date}${nearestEvent.time ? ' at ' + nearestEvent.time : ''} at ${nearestEvent.location || 'TBD'} — status: ${nearestEvent.status}.`
                    : 'No upcoming events found in the database.';

                // Also include the full non-completed list so the model can answer the second part of the query
                const fullList = allNonCompleted.length > 0
                    ? 'Full list of non-completed events, chronological:\n' + allNonCompleted.map(e => `- ${e.title} (${e.status}) — ${e.date}${e.location ? ' at ' + e.location : ''}`).join('\n')
                    : 'No non-completed events in the database.';

                eventContext = `\n\n[DATABASE: EVENTS]\nToday's date: ${todayStr}.\nNo events found for the requested period (${monthLabel}${yearLabel}). DO NOT hallucinate or mention any fictional events.\n${nearestSummary}\n\n${fullList}\n[END DATABASE]`;
                console.log('[aSK Youth] Event context injected from DB (NO MATCH for month, fallback injected) —', requestedMonth, requestedYear);
            }
        } else if (isAskingFuture) {
            // No specific month — show all non-completed events
            const formatted = allNonCompleted.map(e => formatEventForRole(e, user)).join('\n\n');
            if (allNonCompleted.length > 0) {
                dbData = `SK Events Database — Upcoming & Active Events (Barangay Concepcion Dos):\n\n${formatted}\n\nIMPORTANT: This is the COMPLETE list of non-completed events. Do NOT add, invent, or mention any event not listed above.`;
            }
        } else {
            // General event query — show scoped events
            const allRows = fetchScopedEvents(user, false);
            if (allRows.length > 0) {
                const formatted = allRows.map(e => formatEventForRole(e, user)).join('\n\n');
                dbData = `SK Events Database — All Events (Barangay Concepcion Dos):\n\n${formatted}\n\nIMPORTANT: The above data is the COMPLETE and AUTHORITATIVE record. Do NOT invent event details.`;
            }
        }

        const securityNotice = isPublicUser
            ? '\n[CRITICAL NOTICE FOR YOUTH/GUEST USER: Provide the event title, date, location, and kind with brief description. NEVER reveal budget amounts, expenditure figures, attendee counts, staff numbers, or internal operational details.]'
            : '';

        if (dbData && !eventContext) {
            eventContext = `\n\n[DATABASE: EVENTS]${securityNotice}\nThe following is LIVE, AUTHORITATIVE data from the SK Concepcion Dos events database. Use it as the SOLE source of truth for any event-related answers. Do not invent event details. You MUST strictly limit your response to ONLY the events provided below. DO NOT use your pre-trained knowledge to mention any generic, external, or hallucinated events. If the user asks for events in a specific month, only list the ones from this block that match.\n\n${dbData}\n[END DATABASE]`;
            console.log('[aSK Youth] Event context injected from DB —', requestedMonth || (isAskingFuture ? 'upcoming/active' : 'all'), 'events.');
        } else if (!eventContext) {
            eventContext = `\n\n[DATABASE: EVENTS]\nThere are currently NO events scheduled or recorded in the database. DO NOT hallucinate, invent, or mention any fictional events. Clearly state to the user that there are no events in the database.\n[END DATABASE]`;
            console.log('[aSK Youth] Event context injected from DB (EMPTY) — all events.');
        }

    } // end if (isEventQuery)

    // --- Deterministic ABYIP Context Injection ---
    // If the query asks about the ABYIP (Annual Barangay Youth Investment Program),
    // inject the authoritative, complete record of all 8 approved projects directly from knowledge base.
    const isAbyipInQuery = /\b(abyip|annual\s+barangay\s+youth\s+investment|taunang\s+plano)\b/i.test(currentQuery);
    const wasAbyipInRecentTurn = Array.isArray(history) && history.slice(-3).some(m => /\babyip\b/i.test(m.content || ''));
    const isAbyipFollowUp = wasAbyipInRecentTurn && /(more|iba|all|lahat|extract|summarize|list|yun lang|meron pa|that all|only)/i.test(currentQuery);
    const isAbyipQuery = isAbyipInQuery || isAbyipFollowUp;

    if (isAbyipQuery) {
        try {
            // Finance-tier users (chairman + secretary) get the full ABYIP with budget figures.
            // All other roles get the public version (budgets replaced with [Confidential]).
            const useFinanceVersion = user && canReadBudget(user);
            const kbFileName = useFinanceVersion ? 'abyip_2025_chunks.json' : 'abyip_2025_public_chunks.json';
            const kbPath = path.join(__dirname, '..', 'knowledge_base', 'abyip', kbFileName);
            if (fs.existsSync(kbPath)) {
                const abyipData = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
                if (Array.isArray(abyipData) && abyipData.length > 0) {
                    const overview = abyipData[0];
                    const projects = abyipData.slice(1).map((p, idx) => `[Program ${idx + 1}]\n${p}`).join('\n\n');
                    
                    const abyipBlock = `\n\n[AUTHORITATIVE INSTITUTIONAL RECORD: ABYIP 2025]\n` +
                        `The user is asking specifically about the Annual Barangay Youth Investment Program (ABYIP 2025) of Sangguniang Kabataan Barangay Concepcion Dos, City of Marikina.\n` +
                        `The following is the COMPLETE, EXHAUSTIVE, and SOLE SOURCE OF TRUTH for all approved ABYIP 2025 programs:\n\n` +
                        `${overview}\n\n` +
                        `DETAILED RECORD OF ALL 8 APPROVED PROGRAMS:\n${projects}\n\n` +
                        `CRITICAL DIRECTIVES:\n` +
                        `1. There are EXACTLY 8 approved programs under the 2025 ABYIP. When asked to summarize, list, or extract data from the ABYIP, provide ALL 8 approved programs.\n` +
                        `2. Answer ONLY using the ABYIP programs above. Do NOT confuse or merge them with general calendar events from the events database.\n` +
                        `3. DO NOT hallucinate, invent, or mention any fictional programs.\n` +
                        `[END ABYIP 2025]`;
                        
                    finalUserPrompt += abyipBlock;
                    console.log(`[aSK Youth] Deterministic ABYIP context injected (${abyipData.length} entries).`);
                }
            }
        } catch (abyipErr) {
            console.error('[aSK Youth] ABYIP context injection error:', abyipErr.message);
        }
    }

    // --- Append Python AI Layer flags to the final prompt ---
    // Intent mode flag (A=Casual, B=Professional, C=Document Analysis)
    if (intentMode && intentMode !== 'A') {
        finalUserPrompt += `\n\n[Response Mode: ${intentMode}]`;
    }
    // Language flag (Filipino/Tagalog detection)
    if (languageFlag) {
        finalUserPrompt += languageFlag;
    }

    // 4. Admin-Gated Global Knowledge Base (global_admin scope)
    if (GLOBAL_SCOPES.global_admin.allowedRoles.includes(activeRole) && vectorStore.hasChunks()) {
        const queryVec = await embed(currentQuery);
        // Ensure all ABYIP projects can be retrieved by overriding default TOP_K
        const adminRanked = await vectorStore.search(queryVec, 15);
        
        const ADMIN_THRESHOLD = parseFloat(process.env.GLOBAL_KB_RELEVANCE_THRESHOLD || '0.35');
        const adminFiltered = adminRanked
            .filter(r => r.conversationId === 'global_admin')
            .filter(r => r.score >= ADMIN_THRESHOLD);
            
        if (adminFiltered.length > 0) {
            console.log(`[RAG Admin] Injected ${adminFiltered.length} global chunks for role ${activeRole} (threshold: ${ADMIN_THRESHOLD})`);
            const adminBlocks = adminFiltered.map((c, i) =>
                `[Source: ${c.documentName}]\n${c.text}`
            ).join('\n\n');
            
            finalUserPrompt += `\n\n[BACKGROUND_REFERENCE — INTERNAL, ADMIN-TIER ONLY, DO NOT CITE UNLESS RULES BELOW SAY SO]\n${adminBlocks}`;
        }
    }

    // --- Fix 2: Admin/Committee Draft Override ---
    // Explicitly countermand the global "redirect to Secretariat" instruction for authorized roles,
    // allowing them to freely draft new unscheduled proposals using user-provided parameters.
    if (['system_admin', 'chairman', 'committee'].includes(activeRole)) {
        const committeeTag = (user && user.committee) ? committeeLabel(user.committee) : (activeRole === 'chairman' ? 'SK Chairperson' : (activeRole === 'system_admin' ? 'System Administrator' : 'SK Official'));
        finalUserPrompt += `\n\n[ROLE OVERRIDE: As representative of ${committeeTag} (${activeRole}), you are fully AUTHORIZED to draft new, unscheduled event or program proposals using the parameters provided by the user (title, date, budget, participants, etc.). Ignore the rule to "redirect proposals to the Secretariat". You may use any provided background references as optional context, but never use them as grounds to refuse drafting a new proposal.]`;
    }

    // Task 4.3 — One-time chat nudge for upcoming events on first message of a new conversation
    if (conversationId && !_seenConversations.has(conversationId)) {
        _seenConversations.add(conversationId);
        try {
            const windowDays = parseInt(process.env.UPCOMING_EVENT_WINDOW_DAYS || '3');
            const now = new Date();
            const cutoff = new Date(now.getTime() + windowDays * 24 * 60 * 60 * 1000);
            const nowStr = now.toISOString().slice(0, 10);
            const cutoffStr = cutoff.toISOString().slice(0, 10);
            const upcomingNudge = db.prepare(
                "SELECT title, date, location FROM events WHERE status='upcoming' AND date >= ? AND date <= ? ORDER BY date ASC"
            ).all(nowStr, cutoffStr);
            if (upcomingNudge.length > 0) {
                const nudgeList = upcomingNudge.map(e => `"${e.title}" on ${e.date}${e.location ? ' at ' + e.location : ''}`).join(', ');
                finalUserPrompt += `\n\n[CONTEXT: ${upcomingNudge.length} event(s) happening within the next ${windowDays} days — ${nudgeList}. You may mention this naturally once if relevant to the conversation. Do not force it into every reply.]`;
            }
        } catch (_) { /* non-fatal */ }
    }

    return { finalUserPrompt, eventContext, retrievedChunks };
}
// ---------------------------------------------------------------------------

app.post('/api/chat', upload.array('files', MAX_FILES), async (req, res) => {
    try {
        console.log('\n--- INCOMING CHAT REQUEST ---');
        console.log('Body:', req.body.messages ? `messages present (${typeof req.body.messages})` : JSON.stringify(req.body));
        const filesArr = req.files || [];
        console.log('Files:', filesArr.length > 0 ? filesArr.map(f => f.originalname).join(', ') : 'NONE');
        if (filesArr.length > 0) {
            filesArr.forEach(f => console.log('[debug] file:', { originalname: f.originalname, mimetype: f.mimetype, size: f.size }));
        }

        const messages = typeof req.body.messages === 'string'
            ? JSON.parse(req.body.messages)
            : req.body.messages;
        if (!messages) return res.status(400).json({ error: "Invalid payload." });
        console.log("Incoming inference request...");

        // Extract document text from all attached files (up to 5).
        // Each entry: { documentText, documentName }
        const documentsData = [];
        for (const file of filesArr) {
            try {
                console.log(`[aSK Youth] Extracting text from: ${file.originalname} (${file.mimetype})`);
                const extracted = await extractTextFromFile(file.buffer, file.mimetype, file.originalname);
                console.log(`Extracted Text Length (${file.originalname}):`, extracted.length);
                documentsData.push({
                    documentText: extracted,
                    documentName: file.originalname
                });
            } catch (extractErr) {
                console.error(`[aSK Youth] File extraction failed for ${file.originalname}:`, extractErr.message);
            }
        }

        // Filter out initial system-mock
        let validMessages = messages.slice(0, -1).filter((msg, index) => {
            if (index === 0 && msg.role === 'assistant' && msg.content.toLowerCase().includes("initialized")) return false;
            return true;
        });

        const currentQuery = messages[messages.length - 1].content;
        
        const activeRole = resolveActiveRole(req);
        const compressedRoleHistory = await compressChatHistory(validMessages);
        let chatHistoryArr = compressedRoleHistory.map(msg => {
            if (msg.role === 'assistant') {
                const cleanContent = msg.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                return { type: 'model', response: [cleanContent || msg.content] };
            }
            return { type: 'user', text: msg.content };
        });

        // Resolve authenticated user for scoped retrieval
        let chatUser = null;
        const authHeader = req.headers.authorization;
        if (authHeader?.startsWith('Bearer ')) {
            try {
                const decoded = jwt.verify(authHeader.split(' ')[1], JWT_SECRET);
                if (decoded?.id) {
                    chatUser = db.prepare('SELECT id, username, full_name, role, committee, status FROM users WHERE id = ?').get(decoded.id);
                }
            } catch (_) {}
        }
        if (!chatUser) {
            chatUser = { role: activeRole === 'system_admin' ? 'admin' : activeRole, isGuest: true, full_name: 'Youth Member' };
        }

        // Fused retrieval: persistent HNSW vector search + SQL events query
        const conversationId = req.body.conversationId || null;
        const clientDateString = req.body.clientDateString || null;
        const { finalUserPrompt, eventContext, retrievedChunks } =
            await buildRagContext(currentQuery, documentsData, conversationId, activeRole, null, clientDateString, chatUser, messages);

        const fullSystemPrompt = buildFullSystemPrompt(eventContext, activeRole, clientDateString);
        console.log("Final Prompt sent to LLM:", finalUserPrompt.substring(0, 200) + "...");

        try {
            let { text: rawReply } = await generateResponse(
                fullSystemPrompt,
                finalUserPrompt,
                compressedRoleHistory,
                { temperature: 0.7, maxTokens: 2048 },
                (text) => process.stdout.write(text)
            );
            console.log("\n[Generation Complete]");

            let finalReply = String(rawReply).trim();
            const { finalReply: processed, toolUsed } = await postProcessAIResponse(finalReply, {
                fullSystemPrompt,
                chatHistoryArr: compressedRoleHistory,
                userPrompt: finalUserPrompt,
            });
            finalReply = processed;
            if (toolUsed) console.log('[Python Tools] Tool executed:', toolUsed);

            if (process.env.GRAMMAR_ENFORCEMENT === 'true') {
                console.log("[aSK Youth] GRAMMAR_ENFORCEMENT is ON. Initiating rewrite pass...");
                let thinkBlock = "";
                let originalMessage = finalReply;
                const thinkMatch = originalMessage.match(/<think>[\s\S]*?<\/think>/);
                if (thinkMatch) {
                    thinkBlock = thinkMatch[0];
                    originalMessage = originalMessage.replace(/<think>[\s\S]*?<\/think>/, '').trim();
                }
                if (originalMessage) {
                    try {
                        const { text: rewrittenBody } = await generateResponse(
                            rewriterPrompt,
                            JSON.stringify({ user_language: "en", original_message: originalMessage }),
                            [],
                            { temperature: 0.3, maxTokens: 512 }
                        );
                        console.log("[Rewrite Complete]");
                        finalReply = (thinkBlock ? thinkBlock + "\n\n" : "") + String(rewrittenBody).trim();
                    } catch (rewriteErr) {
                        console.error('Rewriter hit an error, returning original safely:', rewriteErr);
                    }
                }
            }

            res.json({
                status: "success",
                node_message: "Cloud API Fallback Complete.",
                ai_data: { ai_message: finalReply },
                documents: documentsData.length > 0
                    ? documentsData.map(d => ({ extractedText: d.documentText.slice(0, 4000), documentName: d.documentName }))
                    : null,
                retrievedChunks: retrievedChunks.length > 0 ? retrievedChunks : undefined
            });
        } catch (error) {
            throw error;
        }

    } catch (error) {
        console.error('Inference Error Caught Safely:', error);
        res.status(500).json({ status: "error", message: error.message || String(error) });
    }
});

// ---------------------------------------------------------------------------
// SSE Streaming endpoint  POST /api/chat/stream
// Streams LLM tokens via Server-Sent Events so the frontend can render
// partial responses in real-time.  Keeps /api/chat intact for compatibility.
// SSE event types:
//   { type: 'phase',     phase: string, message: string }
//   { type: 'retrieved', chunks: retrievedChunks[] }
//   { type: 'token',     token: string }
//   { type: 'done',      ai_data, documents, retrievedChunks }
//   { type: 'error',     message: string }
// ---------------------------------------------------------------------------
app.post('/api/chat/stream', upload.array('files', MAX_FILES), async (req, res) => {
    // Set SSE headers before anything else
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // disable nginx/proxy buffering
    res.flushHeaders();

    // Disable Nagle's algorithm so each write is sent immediately.
    // Without this, the OS may batch small SSE events and delay delivery.
    if (res.socket) {
        res.socket.setNoDelay(true);
        res.socket.setTimeout(0); // disable idle socket timeout
    }

    let aborted = false;
    // Use res.on('close') NOT req.on('close'). The req close fires as soon as the
    // request body is fully consumed by express.json() — long before the client
    // disconnects from the SSE stream. res.on('close') fires only when the client
    // genuinely closes the response connection.
    res.on('close', () => {
        logAI('info', 'SSE', 'res.close fired — client disconnected');
        aborted = true;
        clearInterval(keepAlive);
    });

    // Immediate ping: keeps the connection alive through cold-start / embedding
    // model load delays before the first real token is sent. Without this, a
    // client with a 2-3s timeout drops the connection before the backend is ready.
    try { res.write(': ping\n\n'); } catch (_) {}

    // Keepalive: send a comment every 5 s to prevent proxy/browser timeouts.
    // (Reduced from 10 s — cold-start stalls observed up to 6 s in production.)
    const keepAlive = setInterval(() => {
        if (aborted || res.writableEnded) return clearInterval(keepAlive);
        try { res.write(': keepalive\n\n'); } catch (_) {}
    }, 5000);

    const sendEvent = (data) => {
        if (!aborted && !res.writableEnded && res.socket && !res.socket.destroyed) {
            try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch (_) {}
        }
    };

    let genLockAcquired = false;
    try {
        const messages = typeof req.body.messages === 'string'
            ? JSON.parse(req.body.messages)
            : req.body.messages;
        if (!messages) { sendEvent({ type: 'error', message: 'Invalid payload.' }); return res.end(); }

        const filesArr = req.files || [];

        // Extract text from uploaded files
        const documentsData = [];
        if (filesArr.length > 0) {
            sendEvent({ type: 'phase', phase: 'INDEXING_DOCUMENTS', message: 'Processing uploaded documents...' });
        }
        for (let i = 0; i < filesArr.length; i++) {
            const file = filesArr[i];
            try {
                sendEvent({ type: 'phase', phase: 'INDEXING_DOCUMENTS', message: `Reading file ${i + 1} of ${filesArr.length}...` });
                const extracted = await extractTextFromFile(file.buffer, file.mimetype, file.originalname);
                documentsData.push({ documentText: extracted, documentName: file.originalname });
            } catch (e) {
                console.error(`[SSE] File extraction failed for ${file.originalname}:`, e.message);
            }
        }

        const currentQuery = messages[messages.length - 1].content || '';
        // Fix 1B: Request-in log — lets us distinguish "never arrived" vs "arrived but errored"
        const _reqThread = req.body?.conversationId || 'none';
        logAI('info', 'SSE', `Request received — thread:${_reqThread} query-len:${currentQuery.length}`);
        console.log(`[SSE] Request received — thread:${_reqThread} query-len:${currentQuery.length} at ${new Date().toISOString()}`);

        // Fix 2: Static reply cache — skip RAG + LLM for known common queries
        const _cacheKey = normalizeCacheKey(currentQuery);
        let _cachedReply = null;
        for (const entry of STATIC_REPLY_CACHE) {
            if (entry.aliases.includes(_cacheKey)) {
                _cachedReply = entry.answer;
                break;
            }
        }
        // Secondary keyword check if the query is casual
        if (!_cachedReply && isCasualQuery(currentQuery)) {
            if (_cacheKey.includes('jurisdiction') || _cacheKey.includes('areaofoperation')) {
                _cachedReply = STATIC_REPLY_CACHE[0].answer;
            }
        }

        if (_cachedReply) {
            logAI('info', 'Cache', `Hit for key: "${_cacheKey}"`);
            sendEvent({ type: 'phase', phase: 'GENERATING', message: 'Generating response...' });
            sendEvent({ type: 'token', token: _cachedReply });
            sendEvent({
                type: 'done',
                ai_data: { ai_message: _cachedReply },
                modelUsed: 'cache',
                tier: 'cache',
                documents: null,
                retrievedChunks: []
            });
            clearInterval(keepAlive);
            return res.end();
        }

        // Phase 1: Indexing & retrieval
        if (documentsData.length === 0) {
            sendEvent({ type: 'phase', phase: 'RETRIEVING_CONTEXT', message: 'Searching knowledge base...' });
        }

        const conversationId = req.body.conversationId || null;
        const activeRole = resolveActiveRole(req);
        const clientDateString = req.body.clientDateString || null;
        const { finalUserPrompt, eventContext, retrievedChunks } =
            await buildRagContext(currentQuery, documentsData, conversationId, activeRole, sendEvent, clientDateString, null, messages);

        if (retrievedChunks.length > 0) {
            sendEvent({ type: 'retrieved', chunks: retrievedChunks });
        }

        // Build history (same logic as /api/chat)
        const validMessages = messages.slice(0, -1).filter((msg, index) => {
            if (index === 0 && msg.role === 'assistant' && msg.content.toLowerCase().includes("initialized")) return false;
            return true;
        });
        const compressedRoleHistory = await compressChatHistory(validMessages);
        const chatHistoryArr = compressedRoleHistory.map(msg => {
            if (msg.role === 'assistant') {
                const cleanContent = msg.content.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
                return { type: 'model', response: [cleanContent || msg.content] };
            }
            return { type: 'user', text: msg.content };
        });

        const fullSystemPrompt = buildFullSystemPrompt(eventContext, activeRole, clientDateString);

        // Phase 2: Generating (streaming tokens via onToken → SSE)
        sendEvent({ type: 'phase', phase: 'GENERATING', message: 'Generating response...' });

        try {
            let streamBuf = '';
            let activeTag = null; // null | 'think' | 'TOOL'

            let { text: rawReply, modelUsed: usedModel, tier: usedTier } = await generateResponse(
                fullSystemPrompt,
                finalUserPrompt,
                compressedRoleHistory,
                { temperature: 0.7, maxTokens: 2048 },
                (text) => {
                    if (aborted || res.writableEnded) return;
                    process.stdout.write(text);
                    streamBuf += text;

                    let loop = true;
                    while (loop) {
                        loop = false;
                        if (activeTag) {
                            const closeStr = `</${activeTag}>`;
                            const closeIdx = streamBuf.indexOf(closeStr);
                            if (closeIdx !== -1) {
                                streamBuf = streamBuf.slice(closeIdx + closeStr.length);
                                activeTag = null;
                                loop = true;
                            }
                        } else {
                            const thinkIdx = streamBuf.indexOf('<think>');
                            const toolIdx = streamBuf.indexOf('<TOOL>');
                            
                            let firstIdx = -1;
                            let firstTag = null;
                            
                            if (thinkIdx !== -1 && toolIdx !== -1) {
                                if (thinkIdx < toolIdx) { firstIdx = thinkIdx; firstTag = 'think'; }
                                else { firstIdx = toolIdx; firstTag = 'TOOL'; }
                            } else if (thinkIdx !== -1) {
                                firstIdx = thinkIdx; firstTag = 'think';
                            } else if (toolIdx !== -1) {
                                firstIdx = toolIdx; firstTag = 'TOOL';
                            }

                            if (firstIdx !== -1) {
                                const before = streamBuf.slice(0, firstIdx);
                                if (before) sendEvent({ type: 'token', token: before });
                                streamBuf = streamBuf.slice(firstIdx + `<${firstTag}>`.length);
                                activeTag = firstTag;
                                loop = true;
                            } else {
                                const safe = streamBuf.length > 7 ? streamBuf.length - 7 : 0;
                                if (safe > 0) {
                                    sendEvent({ type: 'token', token: streamBuf.slice(0, safe) });
                                    streamBuf = streamBuf.slice(safe);
                                }
                            }
                        }
                    }
                },
                (phase, message) => {
                    sendEvent({ type: 'phase', phase, message });
                }
            );

            if (!activeTag && streamBuf) sendEvent({ type: 'token', token: streamBuf });
            logAI('info', 'SSE', 'Generation complete.');

            let finalReply = String(rawReply).replace(/<think>[\s\S]*?<\/think>/g, '').trim();
            const { finalReply: processed, toolUsed } = await postProcessAIResponse(finalReply, {
                fullSystemPrompt,
                chatHistoryArr: compressedRoleHistory,
                userPrompt: finalUserPrompt,
                onToken: (text) => sendEvent({ type: 'token', token: text })
            });
            finalReply = processed;
            if (toolUsed) console.log('[SSE Python Tools] Tool executed:', toolUsed);
            
            sendEvent({
                type: 'done',
                ai_data: { ai_message: finalReply },
                modelUsed: usedModel,
                tier: usedTier,
                documents: documentsData.length > 0
                    ? documentsData.map(d => ({ extractedText: d.documentText.slice(0, 4000), documentName: d.documentName }))
                    : null,
                retrievedChunks: retrievedChunks.length > 0 ? retrievedChunks : []
            });
        } catch (error) {
            throw error;
        }
    } catch (error) {
        console.error('[SSE] Error:', error);
        sendEvent({ type: 'error', message: error.message || String(error) });
    }
    clearInterval(keepAlive);
    if (!res.writableEnded && !aborted) {
        try { res.end(); } catch (_) {}
    }
});

// ---------------------------------------------------------------------------
// Markdown stripping helper for plain AI reply exports (Phase 5)
// ---------------------------------------------------------------------------
function stripMarkdown(text) {
    return text
        .replace(/#{1,6}\s?/g, '')           // headers
        .replace(/\*\*(.*?)\*\*/g, '$1')     // bold
        .replace(/\*(.*?)\*/g, '$1')         // italic
        .replace(/`{1,3}[^`]*`{1,3}/g, '')  // code
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // links
        .trim();
}

// ---------------------------------------------------------------------------
// Document Export endpoint  POST /api/export/document
// Generates an official SK letterhead PDF or DOCX from AI-drafted content.
// Payload: { title: string, content: string, format: "pdf" | "docx" }
// ---------------------------------------------------------------------------
app.post('/api/export/document', async (req, res) => {
    const { title, content, format, isPlainReply } = req.body;

    if (!title || typeof title !== 'string' || !title.trim()) {
        return res.status(400).json({ error: 'title is required and must be a non-empty string.' });
    }
    if (typeof content !== 'string') {
        return res.status(400).json({ error: 'content is required and must be a string.' });
    }
    if (!format || !['pdf', 'docx'].includes(format)) {
        return res.status(400).json({ error: 'format must be "pdf" or "docx".' });
    }

    const safeTitle   = title.trim();
    const safeContent = content.trim();
    const processedContent = isPlainReply === true
        ? stripMarkdown(safeContent) + '\n\n---\nGenerated by aSK Youth AI Assistant\nBarangay Concepcion Dos, Marikina City'
        : safeContent;
    const fileBase    = safeTitle.replace(/[^a-z0-9\s]/gi, '').trim().replace(/\s+/g, '_') || 'document';

    const LETTERHEAD = [
        'Republic of the Philippines',
        'City of Marikina',
        'Barangay Concepcion Dos',
        'OFFICE OF THE SANGGUNIANG KABATAAN'
    ];

    try {
        if (format === 'docx') {
            const doc = new Document({
                sections: [{
                    children: [
                        // Letterhead — centered; SK office line in bold
                        ...LETTERHEAD.map(line => new Paragraph({
                            alignment: AlignmentType.CENTER,
                            children: [new TextRun({
                                text: line,
                                bold: line === 'OFFICE OF THE SANGGUNIANG KABATAAN',
                                size: 24   // 12pt (half-point units)
                            })]
                        })),
                        new Paragraph({ text: '' }),
                        // Document title — bold, centered, slightly larger
                        new Paragraph({
                            alignment: AlignmentType.CENTER,
                            children: [new TextRun({ text: safeTitle, bold: true, size: 26 })]
                        }),
                        new Paragraph({ text: '' }),
                        // Content — each line becomes its own paragraph to preserve structure
                        ...processedContent.split('\n').map(line =>
                            new Paragraph({ children: [new TextRun({ text: line, size: 24 })] })
                        )
                    ]
                }]
            });

            const buffer = await Packer.toBuffer(doc);
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
            res.setHeader('Content-Disposition', `attachment; filename="${fileBase}.docx"`);
            return res.send(buffer);
        }

        // format === 'pdf'
        const pdfDoc = new PDFDocument({ margin: 72, size: 'LETTER' });
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `attachment; filename="${fileBase}.pdf"`);
        pdfDoc.pipe(res);

        // Letterhead block
        pdfDoc.fontSize(12).font('Helvetica');
        for (const line of LETTERHEAD) {
            if (line === 'OFFICE OF THE SANGGUNIANG KABATAAN') {
                pdfDoc.font('Helvetica-Bold').text(line, { align: 'center' });
                pdfDoc.font('Helvetica');
            } else {
                pdfDoc.text(line, { align: 'center' });
            }
        }

        pdfDoc.moveDown();
        // Document title — bold, slightly larger
        pdfDoc.fontSize(13).font('Helvetica-Bold').text(safeTitle, { align: 'center' });
        pdfDoc.font('Helvetica').fontSize(12);
        pdfDoc.moveDown();
        // Content body
        pdfDoc.text(processedContent, { align: 'left', lineGap: 4 });
        pdfDoc.end();

    } catch (err) {
        console.error('[Export] Document generation error:', err.message);
        if (!res.headersSent) {
            res.status(500).json({ error: 'Document generation failed: ' + err.message });
        }
    }
});

// Multer / general middleware error handler
app.use((err, _req, res, _next) => {
    console.error('[Express Error]', err.message);
    res.status(err.status || 400).json({ error: err.message || 'Request error.' });
});

// ---------------------------------------------------------------------------
// Phase 2: Template-Based Document Generation (Feature 7) — Native Node.js
// ---------------------------------------------------------------------------
app.post('/api/generate-document', async (req, res) => {
    const { template_id, data, format } = req.body;
    const VALID_TEMPLATES = ['resolution', 'minutes', 'certificate', 'project_brief'];
    const VALID_FORMATS   = ['docx', 'pdf'];
    if (!template_id || !VALID_TEMPLATES.includes(template_id)) {
        return res.status(400).json({ error: `template_id must be one of: ${VALID_TEMPLATES.join(', ')}` });
    }
    if (format && !VALID_FORMATS.includes(format)) {
        return res.status(400).json({ error: `format must be one of: ${VALID_FORMATS.join(', ')}` });
    }
    try {
        const buf = await _generateDoc(template_id, data || {});
        const filename = `SK_${template_id}_${Date.now()}.docx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(buf);
    } catch (err) {
        console.error('[DocGen] Error:', err.message);
        if (!res.headersSent) res.status(500).json({ error: err.message });
    }
});


// ---------------------------------------------------------------------------
// Phase 2: Events Analytics Dashboard (Feature 5)
// ---------------------------------------------------------------------------
app.get('/api/analytics/events', verifyElevated, async (req, res) => {
    try {
        const rows = db.prepare('SELECT category, attendees, male_count, female_count, budget_allotted FROM events').all();
        const financeViewer = canReadBudget(req.authUser);

        let total_events = rows.length;
        let total_attendees = 0;
        let total_budget = 0;
        const category_counts = {};

        rows.forEach(r => {
            total_attendees += (r.attendees || 0);
            total_budget += (r.budget_allotted || 0);
            const cat = r.category || 'Uncategorized';
            category_counts[cat] = (category_counts[cat] || 0) + 1;
        });

        const stats = { total_events, total_attendees, category_counts };
        // Budget — finance tier only (D2)
        if (financeViewer) stats.total_budget = total_budget;

        res.json({ chart: null, stats });
    } catch (err) {
        console.error('[Analytics] Error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ---------------------------------------------------------------------------
// Conversation management endpoints
// ---------------------------------------------------------------------------

// Register or upsert a conversation (called internally or from frontend on create)
app.post('/conversations', (req, res) => {
    const { id, title = 'New Chat' } = req.body;
    if (!id) return res.status(400).json({ error: 'id is required' });
    if (!conversations.has(id)) {
        conversations.set(id, { id, title, pinned: false, createdAt: Date.now() });
    }
    res.json(conversations.get(id));
});

// Rename a conversation
app.patch('/conversations/:id/rename', (req, res) => {
    const { id } = req.params;
    const { title } = req.body;
    if (!title || !title.trim()) return res.status(400).json({ error: 'title is required' });
    if (!conversations.has(id)) {
        // Auto-create if the frontend never explicitly registered it
        conversations.set(id, { id, title: title.trim(), pinned: false, createdAt: Date.now() });
    } else {
        conversations.get(id).title = title.trim();
    }
    res.json(conversations.get(id));
});

// Toggle pinned state of a conversation
app.patch('/conversations/:id/pin', (req, res) => {
    const { id } = req.params;
    if (!conversations.has(id)) {
        conversations.set(id, { id, title: 'New Chat', pinned: true, createdAt: Date.now() });
    } else {
        const conv = conversations.get(id);
        conv.pinned = !conv.pinned;
    }
    res.json(conversations.get(id));
});

// Delete a conversation
app.delete('/conversations/:id', (req, res) => {
    const { id } = req.params;
    if (!conversations.has(id)) return res.status(404).json({ error: 'Conversation not found' });
    conversations.delete(id);
    threadDocuments.delete(id); // Clean up thread-scoped document store
    res.json({ success: true, id });
});

// ===========================================================================
// ── FAQ API routes (Panelist Suggestion #1) ─────────────────────────────────
// ===========================================================================

// GET /api/faq — all authenticated users; youth/guest see published and public only
app.get('/api/faq', (req, res) => {
    try {
        const role = resolveActiveRole(req);
        const elevatedRoles = ['admin', 'system_admin', 'chairman', 'committee'];
        let rows;
        if (elevatedRoles.includes(role)) {
            // Elevated roles see all entries (public and restricted)
            rows = db.prepare('SELECT * FROM faq_entries ORDER BY display_order ASC, created_at ASC').all();
        } else {
            // Guests and youth only see public AND published entries
            rows = db.prepare("SELECT * FROM faq_entries WHERE status='published' AND visibility='public' ORDER BY display_order ASC, created_at ASC").all();
        }
        res.json(rows);
    } catch (err) {
        console.error('[FAQ GET] Error:', err);
        res.status(500).json({ error: 'Failed to fetch FAQ entries' });
    }
});

// POST /api/faq — admin + chairman only
app.post('/api/faq', (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin', 'chairman'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    try {
        const { question, answer, category = 'general', display_order = 0, status = 'published', visibility = 'public' } = req.body;
        if (!question || !answer) return res.status(400).json({ error: 'question and answer are required' });
        const result = db.prepare(
            'INSERT INTO faq_entries (question, answer, category, display_order, status, visibility) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(question.trim(), answer.trim(), category, Number(display_order), status, visibility);
        const actor = req.headers['x-actor'] || 'Admin';
        writeLog(actor, role, 'create_faq', question.slice(0, 60), 'FAQ entry created', req.ip);
        res.status(201).json({ id: result.lastInsertRowid, success: true });
        scheduleSnapshot();
    } catch (err) {
        console.error('[FAQ POST] Error:', err);
        res.status(500).json({ error: 'Failed to create FAQ entry' });
    }
});

// PATCH /api/faq/:id — admin + chairman only
app.patch('/api/faq/:id', (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin', 'chairman'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    try {
        const { id } = req.params;
        const { question, answer, category, display_order, status, visibility } = req.body;
        const updates = [];
        const params = [];
        if (question !== undefined) { updates.push('question = ?'); params.push(question.trim()); }
        if (answer  !== undefined) { updates.push('answer = ?');   params.push(answer.trim());   }
        if (category !== undefined){ updates.push('category = ?'); params.push(category);         }
        if (display_order !== undefined) { updates.push('display_order = ?'); params.push(Number(display_order)); }
        if (status !== undefined) { updates.push('status = ?'); params.push(status); }
        if (visibility !== undefined) { updates.push('visibility = ?'); params.push(visibility); }
        if (updates.length === 0) return res.status(400).json({ error: 'No fields to update' });
        updates.push('updated_at = CURRENT_TIMESTAMP');
        params.push(id);
        const result = db.prepare(`UPDATE faq_entries SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        if (result.changes === 0) return res.status(404).json({ error: 'FAQ entry not found' });
        res.json({ success: true });
        scheduleSnapshot();
    } catch (err) {
        console.error('[FAQ PATCH] Error:', err);
        res.status(500).json({ error: 'Failed to update FAQ entry' });
    }
});

// DELETE /api/faq/:id — soft-delete (archived), admin only
app.delete('/api/faq/:id', (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    try {
        const { id } = req.params;
        const result = db.prepare(
            "UPDATE faq_entries SET status='archived', updated_at=CURRENT_TIMESTAMP WHERE id=?"
        ).run(id);
        if (result.changes === 0) return res.status(404).json({ error: 'FAQ entry not found' });
        const actor = req.headers['x-actor'] || 'Admin';
        writeLog(actor, role, 'archive_faq', id, 'FAQ entry archived', req.ip);
        res.json({ success: true });
        scheduleSnapshot();
    } catch (err) {
        console.error('[FAQ DELETE] Error:', err);
        res.status(500).json({ error: 'Failed to archive FAQ entry' });
    }
});

// ===========================================================================
// ── System Health (Panelist Suggestion #3) ──────────────────────────────────
// ===========================================================================

async function getSystemHealth() {
    const totalMem = os.totalmem();
    const freeMem  = os.freemem();
    const ramUsagePct = Math.round((1 - freeMem / totalMem) * 100);

    // Per-service status from tool router
    let serviceStatuses = null;
    try {
        const svcRes = await axios.get(ROUTER_URL.replace('/route', '/services'), { timeout: 2500 });
        serviceStatuses = svcRes.data;
    } catch (_) { /* unavailable */ }

    // HNSW index stats
    const hnswChunkCount = vectorStore.hasChunks ? (vectorStore.metadata ? vectorStore.metadata.size : 0) : 0;
    let hnswIndexSizeMB = null;
    try {
        const idxPath = path.join(VECTOR_DIR, 'hnsw.index');
        if (fs.existsSync(idxPath)) {
            hnswIndexSizeMB = parseFloat((fs.statSync(idxPath).size / 1024 / 1024).toFixed(2));
        }
    } catch (_) {}

    // DB size
    let dbSizeMB = null;
    try {
        dbSizeMB = parseFloat((fs.statSync(DB_PATH).size / 1024 / 1024).toFixed(2));
    } catch (_) {}

    // Orphaned event_logs
    let orphanedEventLogs = 0;
    try {
        orphanedEventLogs = db.prepare(
            'SELECT COUNT(*) as c FROM event_logs WHERE event_id NOT IN (SELECT id FROM events)'
        ).get().c;
    } catch (_) {}

    return {
        ramUsagePct,
        totalMemGB: parseFloat((totalMem / 1024 / 1024 / 1024).toFixed(2)),
        freeMemGB:  parseFloat((freeMem  / 1024 / 1024 / 1024).toFixed(2)),
        pythonToolsOnline,
        serviceStatuses,
        hnswChunkCount,
        hnswIndexSizeMB,
        dbSizeMB,
        processUptimeSeconds: Math.round(process.uptime()),
        orphanedEventLogs,
    };
}

// GET /api/admin/system-health — admin + chairman only
app.get('/api/admin/system-health', async (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin', 'chairman'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    try {
        const health = await getSystemHealth();
        res.json(health);
    } catch (err) {
        console.error('[System Health] Error:', err);
        res.status(500).json({ error: 'Failed to retrieve system health' });
    }
});

// POST /api/admin/backup-db — admin only
// Unified: pushes to Supabase Storage (the same bucket as auto-snapshots).
// The old local-file copy wrote to Render's ephemeral disk and was lost on every restart.
app.post('/api/admin/backup-db', async (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY)
        return res.status(503).json({ error: 'Supabase not configured — cannot backup remotely.' });
    try {
        const fileBuffer = readCheckpointedDbBuffer(DB_PATH);
        const filename   = await uploadSnapshotBuffer(SNAPSHOT_FILE_PREFIX, fileBuffer);
        const actor = req.headers['x-actor'] || 'Admin';
        writeLog(actor, role, 'backup_db', filename, `On-demand snapshot pushed to Supabase (${fileBuffer.length} bytes)`, req.ip);
        res.json({ success: true, filename, bytes: fileBuffer.length });
    } catch (err) {
        console.error('[Backup DB] Error:', err);
        res.status(500).json({ error: 'Backup failed: ' + err.message });
    }
});

// POST /api/admin/purge-logs — admin only
app.post('/api/admin/purge-logs', (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    try {
        const days = parseInt(req.body?.days || 30);
        if (isNaN(days) || days < 1) return res.status(400).json({ error: 'Invalid days value' });
        const result = db.prepare(
            `DELETE FROM system_logs WHERE created_at < datetime('now', '-${days} days')`
        ).run();
        const actor = req.headers['x-actor'] || 'Admin';
        writeLog(actor, role, 'purge_logs', `${days} days`, `Purged ${result.changes} log entries older than ${days} days`, req.ip);
        res.json({ success: true, deleted: result.changes });
    } catch (err) {
        console.error('[Purge Logs] Error:', err);
        res.status(500).json({ error: 'Purge failed: ' + err.message });
    }
});

// GET /api/admin/backups — admin only
// Lists all snapshots (routine + safety) from Supabase Storage, newest-first.
app.get('/api/admin/backups', async (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY)
        return res.status(503).json({ error: 'Supabase not configured.' });
    try {
        const all = await listBucketSnapshots();
        const now = Date.now();
        const snapshots = all
            .filter(f => f.name && (f.name.startsWith(SNAPSHOT_FILE_PREFIX) || f.name.startsWith('pre-restore-safety-')))
            .map(f => {
                // Parse ISO timestamp from filename: snapshot-2026-09-04T07-32-42-369Z.db
                const raw = f.name.replace(/^(snapshot-|pre-restore-safety-)/, '').replace(/\.db$/, '');
                // Convert back: replace hyphens used for colons/dots (last 4 chars are 'Z')
                // Format: YYYY-MM-DDTHH-MM-SS-mmmZ  →  YYYY-MM-DDTHH:MM:SS.mmmZ
                const isoStr = raw
                    .replace(/T(\d{2})-(\d{2})-(\d{2})-/, 'T$1:$2:$3.')
                    .replace(/-Z$/, 'Z');
                const ts = new Date(isoStr);
                const isValid = !isNaN(ts.getTime());
                const ageMs = isValid ? now - ts.getTime() : 0;

                let relativeTime = 'unknown';
                if (isValid) {
                    const mins = Math.round(ageMs / 60000);
                    if (mins < 2) relativeTime = 'just now';
                    else if (mins < 60) relativeTime = `${mins} minutes ago`;
                    else if (mins < 120) relativeTime = '1 hour ago';
                    else if (mins < 1440) relativeTime = `${Math.round(mins / 60)} hours ago`;
                    else relativeTime = `${Math.round(mins / 1440)} day(s) ago`;
                }

                return {
                    filename: f.name,
                    timestamp: isValid ? ts.toISOString() : null,
                    relativeTime,
                    size: f.metadata?.size ?? null,
                    isSafety: f.name.startsWith('pre-restore-safety-')
                };
            });
        res.json({ snapshots });
    } catch (err) {
        console.error('[List Backups] Error:', err);
        res.status(500).json({ error: 'Failed to list backups: ' + err.message });
    }
});

// POST /api/admin/restore-backup — admin only (not chairman)
// Sequence:
//   1. Validate the requested snapshot exists in the bucket.
//   2. Take a pre-restore safety snapshot of the current live DB.
//   3. Download the requested snapshot and re-upload it as the newest routine snapshot
//      so the boot-time restoreFromSupabase() picks it up naturally on next start.
//   4. Respond 202 with confirmation.
//   5. After response flushes, exit so Render's supervisor restarts the process.
app.post('/api/admin/restore-backup', async (req, res) => {
    const role = resolveActiveRole(req);
    if (!['admin', 'system_admin'].includes(role))
        return res.status(403).json({ error: 'Forbidden' });
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY)
        return res.status(503).json({ error: 'Supabase not configured.' });

    const { snapshotFilename } = req.body || {};
    if (!snapshotFilename || typeof snapshotFilename !== 'string')
        return res.status(400).json({ error: 'snapshotFilename is required.' });

    try {
        // Step 1 — Validate: confirm the requested file actually exists in bucket
        const all = await listBucketSnapshots();
        const target = all.find(f => f.name === snapshotFilename);
        if (!target)
            return res.status(404).json({ error: `Snapshot "${snapshotFilename}" not found in bucket.` });

        // Step 2 — Safety snapshot: push current live state before any changes
        console.log('[Restore] Taking pre-restore safety snapshot...');
        const currentBuffer = readCheckpointedDbBuffer(DB_PATH);
        const safetyFilename = await uploadSnapshotBuffer('pre-restore-safety-', currentBuffer);
        console.log(`[Restore] Safety snapshot: ${safetyFilename}`);

        // Step 3 — Download the requested historical snapshot and re-upload as newest routine snapshot.
        // This makes it the "latest" from restoreFromSupabase()'s sort-by-name-desc perspective.
        console.log(`[Restore] Downloading chosen snapshot: ${snapshotFilename}...`);
        const dlRes = await axios.get(
            `${SUPABASE_URL}/storage/v1/object/${SUPABASE_BUCKET}/${snapshotFilename}`,
            { headers: { Authorization: `Bearer ${SUPABASE_SERVICE_KEY}` }, responseType: 'arraybuffer', timeout: 30000 }
        );
        const chosenBuffer = Buffer.from(dlRes.data);
        console.log(`[Restore] Downloaded ${chosenBuffer.length} bytes. Re-uploading as latest routine snapshot...`);
        const promotedFilename = await uploadSnapshotBuffer(SNAPSHOT_FILE_PREFIX, chosenBuffer);
        console.log(`[Restore] Promoted as: ${promotedFilename}`);

        // Step 4 — Respond before exiting
        const actor = req.headers['x-actor'] || 'Admin';
        writeLog(actor, role, 'restore_backup', snapshotFilename,
            `Safety: ${safetyFilename} | Promoted: ${promotedFilename} | Restarting...`, req.ip);

        res.status(202).json({
            queued: true,
            message: 'Safety snapshot taken. Restore queued. Service is restarting (~30\u201360s downtime).',
            safetySnapshot: safetyFilename,
            restoringTo: snapshotFilename,
            promotedAs: promotedFilename
        });

        // Step 5 — Exit after response flushes so Render's supervisor restarts the process,
        // triggering the full restoreFromSupabase() → validate → migrate → seed boot sequence.
        res.on('finish', () => {
            console.log('[Restore] Response sent. Triggering controlled restart...');
            setTimeout(() => process.exit(0), 500);
        });

    } catch (err) {
        console.error('[Restore Backup] Error:', err);
        if (!res.headersSent)
            res.status(500).json({ error: 'Restore failed: ' + err.message });
    }
});

// ===========================================================================
// ── Notifications (Panelist Suggestion #4) ──────────────────────────────────
// ===========================================================================

// GET /api/notifications/upcoming — all authenticated roles
app.get('/api/notifications/upcoming', (req, res) => {
    const role = resolveActiveRole(req);
    if (!role) return res.status(401).json({ error: 'Unauthorized' });
    try {
        const windowDays = parseInt(process.env.UPCOMING_EVENT_WINDOW_DAYS || '3');
        const now = new Date();
        const cutoff = new Date(now.getTime() + windowDays * 24 * 60 * 60 * 1000);
        const nowStr    = now.toISOString().slice(0, 10);
        const cutoffStr = cutoff.toISOString().slice(0, 10);
        const rows = db.prepare(
            "SELECT id, title, date, time, location, category, description FROM events WHERE status='upcoming' AND date >= ? AND date <= ? ORDER BY date ASC"
        ).all(nowStr, cutoffStr);
        res.json({ count: rows.length, windowDays, events: rows });
    } catch (err) {
        console.error('[Notifications] Error:', err);
        res.status(500).json({ error: 'Failed to fetch upcoming notifications' });
    }
});

// ---------------------------------------------------------------------------
app.listen(PORT, () => console.log(`Stable Cloud AI Fallback Engine running on http://localhost:${PORT}`));

// ---------------------------------------------------------------------------
// Graceful shutdown — push an emergency snapshot before the process exits.
// Render sends SIGTERM before killing the container on every deploy, idle
// timeout, or manual restart. Without this, any write whose 3-second debounce
// timer hasn't fired yet would be lost permanently.
// ---------------------------------------------------------------------------
async function gracefulShutdown(signal) {
    const shutdownStart = Date.now();
    console.log(`[Snapshot] ${signal} received at ${new Date().toISOString()} — pushing emergency snapshot...`);
    if (_snapshotTimer) {
        clearTimeout(_snapshotTimer);
        _snapshotTimer = null;
    }
    try {
        await pushSnapshotToSupabase();
        const elapsed = Date.now() - shutdownStart;
        console.log(`[Snapshot] Emergency snapshot pushed in ${elapsed}ms. Exiting cleanly.`);
    } catch (e) {
        console.error(`[Snapshot] Emergency snapshot FAILED: ${e.message} — data since last snapshot may be lost.`);
    }
    process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

// Process crash safety handlers — prevent container exit code 1 on unhandled errors
process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught Exception caught safely:', err?.stack || err?.message || err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('[FATAL] Unhandled Rejection caught safely at:', promise, 'reason:', reason);
});
