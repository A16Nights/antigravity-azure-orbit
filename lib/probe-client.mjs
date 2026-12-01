// 苍蓝星轨 · 零依赖通道与模型连通性探活（Wave 2 P1 · 借鉴 New API 渠道测速）
export async function probeModelEndpoint(model, { timeoutMs = 15000 } = {}) {
  const apiUrl = String(model?.apiUrl || "").trim();
  const apiKey = String(model?.apiKey || "").trim();
  const apiFormat = String(model?.apiFormat || model?.provider || "openai").toLowerCase();
  const modelId = String(model?.externalModelName || model?.model || model?.name || "").trim();
  if (!apiUrl || !modelId) {
    return { ok: false, status: 0, latencyMs: 0, error: "缺少 apiUrl 或模型 ID" };
  }

  const isAnthropic = apiFormat.includes("anthropic");
  const headers = {
    "Content-Type": "application/json",
    ...(model?.customHeaders && typeof model.customHeaders === "object" ? model.customHeaders : {})
  };
  if (apiKey && !/^(enc:|local-gcm:)/.test(apiKey)) {
    if (isAnthropic) {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = headers["anthropic-version"] || "2023-06-01";
    } else {
      headers["Authorization"] = `Bearer ${apiKey}`;
    }
  }

  const body = isAnthropic
    ? { model: modelId, max_tokens: 32, messages: [{ role: "user", content: "Reply with OK." }] }
    : { model: modelId, max_tokens: 32, messages: [{ role: "user", content: "Reply with OK." }] };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(2000, Number(timeoutMs) || 15000));
  const startedAt = Date.now();
  try {
    const resp = await fetch(apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    const latencyMs = Date.now() - startedAt;
    const text = await resp.text().catch(() => "");
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    const hasReasoning = Boolean(
      parsed?.choices?.[0]?.message?.reasoning_content ||
      (Array.isArray(parsed?.content) && parsed.content.some((b) => b?.type === "thinking"))
    );
    return {
      ok: resp.ok,
      status: resp.status,
      latencyMs,
      hasReasoning,
      message: resp.ok ? `探活成功 (HTTP ${resp.status}, ${latencyMs} ms)` : `探活失败 (HTTP ${resp.status})`,
      error: resp.ok ? "" : (parsed?.error?.message || text.slice(0, 200))
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - startedAt,
      error: String(err?.message || err)
    };
  } finally {
    clearTimeout(timer);
  }
}
