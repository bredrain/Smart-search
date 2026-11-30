import express from "express";
import { config } from "./config.js";
import { listSites, requireSite, requireSiteByKey, requireDocument, createSite, updateSite, deleteSite, rotatePublicKey, rotateHookSecret, publicView } from "./store.js";
import { syncSite, fetchHtml } from "./wordpress.js";
import { extractPage } from "./html.js";
import { checkPageUpdate, applyPageUpdate } from "./hooks.js";
import { findChunks, answer } from "./rag.js";
import { countPoints, dropCollection } from "./vectors.js";
import { createDocument, deleteDocument, deleteSiteDocuments, readDocumentText } from "./documents.js";
import { checkLimits } from "./limits.js";
import { transcribe, speech } from "./voice.js";
import { safeEqual, tooManyFailures, recordFailure, rememberAnswer, isKnownAnswer, securityHeaders } from "./security.js";
import { httpError } from "./errors.js";
import { logged, logEvent, note, maskIp } from "./usage.js";

const server = express();
server.set("trust proxy", 1);
server.disable("x-powered-by");
server.use(securityHeaders);
server.use("/admin/api", express.json({ limit: "25mb" }));
server.use("/hooks", express.json({ limit: "10mb" }));
server.use(express.json());
server.use(express.static("public"));

function handle(fn) {
    return async (req, res) => {
        try {
            await fn(req, res);
        } catch (err) {
            if (res.headersSent) {
                if (!err.expose) console.error(err.message);
                return res.end();
            }
            if (err.expose) {
                return res.status(err.status).json({ error: err.message });
            }
            console.error(err.message, err.data?.status?.error || "");
            res.status(500).json({ error: "Server error" });
        }
    };
}

function adminAuth(req, res, next) {
    if (tooManyFailures(req.ip)) {
        return res.status(429).json({ error: "Too many wrong keys. Try again in 15 minutes." });
    }
    const key = req.get("x-admin-key") || req.query.key;
    if (!safeEqual(key, config.adminKey)) {
        recordFailure(req.ip);
        logEvent({ event: "admin-login", ip: maskIp(req.ip), status: 401 });
        return res.status(401).json({ error: "Invalid admin key" });
    }
    next();
}

const admin = express.Router();
admin.use(adminAuth);

admin.get("/sites", handle(async (req, res) => {
    res.json(listSites().map(publicView));
}));

admin.post("/sites", handle(async (req, res) => {
    res.status(201).json(publicView(createSite(req.body || {})));
}));

admin.get("/sites/:id", handle(async (req, res) => {
    const site = requireSite(req.params.id);
    res.json({ ...publicView(site), chunks: await countPoints(site.collection) });
}));

admin.put("/sites/:id", handle(async (req, res) => {
    res.json(publicView(updateSite(req.params.id, req.body || {})));
}));

admin.delete("/sites/:id", handle(async (req, res) => {
    const site = requireSite(req.params.id);
    await dropCollection(site.collection);
    deleteSiteDocuments(site.id);
    deleteSite(site.id);
    res.json({ ok: true });
}));

admin.post("/sites/:id/rotate-key", handle(async (req, res) => {
    res.json(publicView(rotatePublicKey(req.params.id)));
}));

admin.post("/sites/:id/rotate-secret", handle(async (req, res) => {
    res.json(publicView(rotateHookSecret(req.params.id)));
}));

function loggedSync(site, trigger) {
    return logged("sync", { site: site.id, trigger }, async () => {
        const result = await syncSite(site);
        note(result);
        return result;
    });
}

admin.post("/sites/:id/sync", handle(async (req, res) => {
    const site = requireSite(req.params.id);
    res.json({ ok: true, ...(await loggedSync(site, "admin")) });
}));

admin.get("/sites/:id/search", handle(async (req, res) => {
    const site = requireSite(req.params.id);
    const found = await logged("admin-search", { site: site.id }, () => findChunks(site, String(req.query.q || ""), String(req.query.lang || ""), 0));
    res.json(found.map((r) => ({ score: r.score, title: r.payload.title, lang: r.payload.lang || "", url: r.payload.url, text: r.payload.text })));
}));

admin.get("/sites/:id/preview", handle(async (req, res) => {
    const site = requireSite(req.params.id);
    let target;
    try {
        target = new URL(String(req.query.url || ""));
    } catch (err) {
        throw httpError(400, "Enter the full page address, starting with https://");
    }
    if (target.origin !== new URL(site.wpUrl).origin) {
        throw httpError(400, "The page must be on the website of this site");
    }
    const selector = req.query.selector === undefined ? site.contentSelector : String(req.query.selector);
    const remove = req.query.remove === undefined ? site.removeSelectors : String(req.query.remove);
    res.json(extractPage(await fetchHtml(site, target.href), selector, remove));
}));

admin.get("/sites/:id/documents", handle(async (req, res) => {
    res.json(requireSite(req.params.id).documents);
}));

admin.get("/sites/:id/documents/:docId", handle(async (req, res) => {
    const doc = requireDocument(req.params.id, req.params.docId);
    res.json({ ...doc, text: readDocumentText(req.params.id, doc.id) });
}));

admin.post("/sites/:id/documents", handle(async (req, res) => {
    const site = requireSite(req.params.id);
    const doc = await logged("document", { site: site.id }, async () => {
        const created = await createDocument(site, req.body || {});
        note({ chars: created.chars, chunks: created.chunks });
        return created;
    });
    res.status(201).json(doc);
}));

admin.delete("/sites/:id/documents/:docId", handle(async (req, res) => {
    await deleteDocument(requireSite(req.params.id), req.params.docId);
    res.json({ ok: true });
}));

admin.post("/speech", handle(async (req, res) => {
    const audio = await logged("admin-speech", {}, () => speech(req.body?.text, String(req.body?.voice || "")));
    res.set("Content-Type", "audio/wav");
    res.send(audio);
}));

server.use("/admin/api", admin);

function publicCors(req, res, next) {
    const origin = req.headers.origin;
    if (origin) {
        res.set("Access-Control-Allow-Origin", origin);
        res.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.set("Access-Control-Allow-Headers", "Content-Type");
        res.set("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
        return res.sendStatus(204);
    }
    next();
}

function checkOrigin(req, site) {
    const origin = req.headers.origin;
    if (!origin || site.allowedOrigins.length === 0) return;
    if (origin.endsWith(`//${req.get("host")}`)) return;
    if (!site.allowedOrigins.includes(origin)) {
        throw httpError(403, "This website is not allowed to use this chat");
    }
}

server.use("/widget-config", publicCors);
server.use("/ask", publicCors);
server.use("/transcribe", publicCors);
server.use("/speak", publicCors);

server.get("/widget-config", handle(async (req, res) => {
    const site = await logged("widget", { ip: maskIp(req.ip) }, async () => {
        const found = requireSiteByKey(String(req.query.key || ""));
        note({ site: found.id });
        checkOrigin(req, found);
        return found;
    });
    res.json({ name: site.name });
}));

server.post("/ask", handle(async (req, res) => {
    const result = await logged("ask", { ip: maskIp(req.ip) }, async () => {
        const site = requireSiteByKey(String(req.body?.key || ""));
        note({ site: site.id });
        checkOrigin(req, site);
        const question = String(req.body?.question || "").trim().slice(0, 1000);
        if (!question) {
            throw httpError(400, "Empty question");
        }
        note({ characters: question.length });
        checkLimits(site.id, req.ip);
        const reply = await answer(site, question, String(req.body?.lang || ""));
        rememberAnswer(site.id, reply.answer);
        return reply;
    });
    res.json(result);
}));

server.post("/hooks/pages/:id", handle(async (req, res) => {
    const { site, update } = await logged("hook", { site: req.params.id, ip: maskIp(req.ip) }, async () => {
        const found = requireSite(req.params.id);
        if (tooManyFailures(req.ip)) {
            throw httpError(429, "Too many wrong secrets. Try again in 15 minutes.");
        }
        if (!safeEqual(req.get("x-hook-secret"), found.hookSecret)) {
            recordFailure(req.ip);
            throw httpError(401, "Invalid hook secret");
        }
        return { site: found, update: checkPageUpdate(found, req.body || {}) };
    });
    const label = `Page ${update.key.id}${update.key.lang ? ` (${update.key.lang})` : ""} on ${site.id}`;
    logged("page-update", { site: site.id, page: update.key.id, lang: update.key.lang || undefined, action: update.action }, async () => {
        const count = await applyPageUpdate(site, update);
        note({ chunks: count });
        return count;
    })
        .then((count) => console.log(`${label}: ${update.action === "delete" ? "deleted" : `${count} chunks`}`))
        .catch((err) => console.error(`${label} failed:`, err.message));
    res.status(202).json({ ok: true });
}));

server.post("/transcribe", express.raw({ type: () => true, limit: "1mb" }), handle(async (req, res) => {
    const text = await logged("transcribe", { ip: maskIp(req.ip) }, async () => {
        const site = requireSiteByKey(String(req.query.key || ""));
        note({ site: site.id });
        checkOrigin(req, site);
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            throw httpError(400, "Empty recording");
        }
        checkLimits(site.id, req.ip);
        return transcribe(req.body, req.get("content-type"));
    });
    res.json({ text });
}));

server.post("/speak", handle(async (req, res) => {
    await logged("speak", { ip: maskIp(req.ip) }, async () => {
        const site = requireSiteByKey(String(req.body?.key || ""));
        note({ site: site.id });
        checkOrigin(req, site);
        if (!isKnownAnswer(site.id, req.body?.text)) {
            throw httpError(403, "Only chat answers can be read aloud");
        }
        checkLimits(site.id, req.ip);
        const controller = new AbortController();
        res.on("close", () => {
            if (!res.writableFinished) controller.abort();
        });
        res.set({ "Content-Type": "audio/pcm", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
        res.flushHeaders();
        await speech(req.body?.text, config.speechVoice, {
            signal: controller.signal,
            onChunk: (chunk) => res.write(chunk),
        });
    });
    res.end();
}));

async function syncAll() {
    for (const site of listSites()) {
        try {
            await loggedSync(site, "schedule");
        } catch (err) {
            console.error(`Scheduled sync failed for ${site.id}:`, err.message);
        }
    }
}

if (config.reloadHours > 0) {
    setInterval(syncAll, config.reloadHours * 60 * 60 * 1000);
    console.log(`Automatic sync every ${config.reloadHours} hours`);
}

server.listen(config.port, config.host, () => {
    console.log(`Server running at http://${config.host}:${config.port}`);
});
