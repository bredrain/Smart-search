import fs from "node:fs";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { config } from "./config.js";

const DAY = 24 * 60 * 60 * 1000;
const logDir = path.join(config.dataDir, "logs");
const store = new AsyncLocalStorage();

export function maskIp(ip) {
    const value = String(ip || "").replace(/^::ffff:/, "");
    if (!value || config.logFullIp) return value;
    if (value.includes(".")) {
        return value.split(".").slice(0, 3).concat("0").join(".");
    }
    return `${value.split(":").slice(0, 3).join(":")}::`;
}

export function logEvent(entry) {
    const now = new Date();
    const line = `${JSON.stringify({ time: now.toISOString(), ...entry })}\n`;
    fs.mkdir(logDir, { recursive: true }, (dirError) => {
        if (dirError) return console.error("Log write failed:", dirError.message);
        fs.appendFile(path.join(logDir, `${now.toISOString().slice(0, 10)}.jsonl`), line, (err) => {
            if (err) console.error("Log write failed:", err.message);
        });
    });
}

export function currentMeter() {
    return store.getStore();
}

export function note(fields, meter = store.getStore()) {
    if (meter) Object.assign(meter.fields, fields);
}

export function track(model, usage, meter = store.getStore()) {
    if (!meter || !usage) return;
    const total = meter.usage[model] || (meter.usage[model] = {});
    const add = (name, value) => {
        const number = Number(value);
        if (number > 0) total[name] = (total[name] || 0) + number;
    };
    add("calls", 1);
    add("input", usage.prompt_tokens ?? usage.input_tokens);
    add("output", usage.completion_tokens ?? usage.output_tokens);
    add("cached", usage.prompt_tokens_details?.cached_tokens ?? usage.input_token_details?.cached_tokens);
    add("reasoning", usage.completion_tokens_details?.reasoning_tokens);
    add("audioOutput", usage.output_token_details?.audio_tokens);
    add("seconds", usage.seconds);
}

export async function logged(event, fields, fn) {
    const meter = { fields: {}, usage: {} };
    const start = Date.now();
    const finish = (status, error) => logEvent({
        event,
        ...fields,
        ...meter.fields,
        status,
        ...(error ? { error } : {}),
        ms: Date.now() - start,
        ...(Object.keys(meter.usage).length ? { usage: meter.usage } : {}),
    });
    try {
        const result = await store.run(meter, fn);
        finish(200);
        return result;
    } catch (err) {
        finish(err.expose ? err.status : 500, err.expose ? err.message : "Server error");
        throw err;
    }
}

function removeOldLogs() {
    if (!(config.logDays > 0)) return;
    const oldest = new Date(Date.now() - config.logDays * DAY).toISOString().slice(0, 10);
    fs.readdir(logDir, (err, files) => {
        if (err) return;
        for (const file of files) {
            if (file.endsWith(".jsonl") && file.slice(0, 10) < oldest) {
                fs.unlink(path.join(logDir, file), () => {});
            }
        }
    });
}

removeOldLogs();
setInterval(removeOldLogs, DAY).unref();
