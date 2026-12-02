import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { probeModelEndpoint, classifyProbeResponse } from "../lib/probe-client.mjs";
import { OrbitStore } from "../lib/orbit-store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const makeTmp = (prefix = "orbit-test-") => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const rmTmp = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {}
};

function startMockServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
        const out = handler(body);
        res.writeHead(out.status || 200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out.body));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}/v1/chat/completions`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test("probe-client: classifies empty_response, content_filter, refusal, and healthy OK", async () => {
  const mock = await startMockServer((body) => {
    if (body.model === "m-empty") {
      return { body: { choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }] } };
    }
    if (body.model === "m-filter") {
      return { body: { choices: [{ message: { role: "assistant", content: "" }, finish_reason: "content_filter" }] } };
    }
    if (body.model === "m-refusal") {
      return { body: { choices: [{ message: { role: "assistant", content: "I'm sorry, but I cannot assist with this request." }, finish_reason: "stop" }] } };
    }
    return { body: { choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] } };
  });

  try {
    const emptyRes = await probeModelEndpoint({ apiUrl: mock.url, model: "m-empty" });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.degraded, true);
    assert.equal(emptyRes.anomalyCode, "empty_response");

    const filterRes = await probeModelEndpoint({ apiUrl: mock.url, model: "m-filter" });
    assert.equal(filterRes.degraded, true);
    assert.equal(filterRes.anomalyCode, "content_filter");
    assert.equal(filterRes.recommendedComplianceTag, "strict");

    const refusalRes = await probeModelEndpoint({ apiUrl: mock.url, model: "m-refusal" });
    assert.equal(refusalRes.degraded, true);
    assert.equal(refusalRes.anomalyCode, "overly_conservative_refusal");
    assert.equal(refusalRes.recommendedComplianceTag, "strict");

    const okRes = await probeModelEndpoint({ apiUrl: mock.url, model: "m-ok" });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.degraded, false);
    assert.equal(okRes.anomalyCode, "");

    assert.equal(
      classifyProbeResponse({ stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] }, true).degraded,
      false
    );
  } finally {
    await mock.close();
  }
});

test("orbit-store: syncs stabilityTier/complianceTag from orchestrator and validates provider id & headers", async () => {
  const tmp = makeTmp("orbit-sync-");
  try {
    const orbitDir = path.join(tmp, "azure-orbit");
    const agyDir = path.join(tmp, "antigravity");
    const orchDir = path.join(tmp, "external-orchestrator");
    fs.mkdirSync(orchDir, { recursive: true });
    fs.writeFileSync(
      path.join(orchDir, "config.json"),
      JSON.stringify({
        providers: [
          {
            id: "high-prov",
            name: "High Prov",
            protocol: "openai",
            baseUrl: "https://example.invalid/v1",
            apiKey: "",
            enabled: false,
            models: ["model-a"],
            stabilityTier: "high",
            complianceTag: "high"
          }
        ]
      }),
      "utf8"
    );

    const store = new OrbitStore({
      dataDir: orbitDir,
      antigravityDir: agyDir,
      orchestratorConfigPath: path.join(orchDir, "config.json")
    });
    const res = await store.importFromOrchestrator(false);
    assert.equal(res.importedProviders, 1);

    const list = store.listProviders();
    const p = list.find((item) => item.id === "high-prov");
    assert.ok(p);
    assert.equal(p.stabilityTier, "high");
    assert.equal(p.complianceTag, "high");

    assert.throws(
      () => store.upsertProvider({ id: "bad'id", name: "Bad", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1" }),
      /渠道 ID/
    );
    assert.throws(
      () => store.upsertProvider({ name: "BadHdr", protocol: "openai", baseUrl: "http://127.0.0.1:1/v1", headers: "[1,2]" }),
      /JSON 对象/
    );
  } finally {
    rmTmp(tmp);
  }
});

test("orbit server: serves /api/proxy/metrics cleanly, blocks Origin: null and CSRF writes, and returns 413 on oversized body", async () => {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "sidecars", "orbit", "server.mjs")], {
    env: {
      ...process.env,
      PORT: "0",
      ANTIGRAVITY_SIDECAR_WEB_PORT: "0",
      ANTIGRAVITY_SIDECAR_UI_TOKEN: "",
      ANTIGRAVITY_SIDECAR_AUTH_TOKEN: "",
      ANTIGRAVITY_SIDECAR_WEB_TOKEN: ""
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const port = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("orbit server startup timeout")), 10000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const m = buf.match(/127\.0\.0\.1:(\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`orbit server exited early with ${code}`));
      });
    });

    const base = `http://127.0.0.1:${port}`;

    const metricsRes = await fetch(`${base}/api/proxy/metrics`);
    assert.equal(metricsRes.status, 200);
    const metricsJson = await metricsRes.json();
    assert.equal(metricsJson.ok, true);
    assert.equal(typeof metricsJson.metrics.mountedCount, "number");

    const nullOrigin = await fetch(`${base}/api/state`, { headers: { Origin: "null" } });
    assert.equal(nullOrigin.status, 401);

    const csrfPost = await fetch(`${base}/api/proxy/circuit-reset`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: "{}"
    });
    assert.equal(csrfPost.status, 401);

    const oversized = await fetch(`${base}/api/native/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pad: "A".repeat(2 * 1024 * 1024 + 4096) })
    });
    assert.equal(oversized.status, 413);
  } finally {
    child.kill();
  }
});
