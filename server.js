import "dotenv/config";
import express from "express";
import fs from "fs";
import cors from "cors";
import OpenAI from "openai";
import { ProxyAgent } from "undici";

const app = express();
app.use(express.json({ limit: "1mb" }));

// CORS：扩展/background 发请求时 origin 可能是 null 或 chrome-extension://
// 用 origin: true 最省事（本机阶段）
app.use(cors({ origin: true }));

// --- Force proxy (v2rayN http:10809) ---
// OpenAI Node SDK / undici 可能不会自动读取 HTTP_PROXY/HTTPS_PROXY
// 所以这里强制设置 dispatcher 走代理
const PROXY_URL =
  process.env.HTTPS_PROXY ||
  process.env.HTTP_PROXY ||
  "http://127.0.0.1:10809"; // 兜底写死（你也可以删掉兜底）

const dispatcher = PROXY_URL ? new ProxyAgent(PROXY_URL) : undefined;

// ✅ 只保留这一份 openai（带代理）
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
  // 强制所有请求用同一个代理 dispatcher
  fetch: (url, init = {}) => fetch(url, { ...init, dispatcher }),
});

const SHARED_SECRET = process.env.AI_SHARED_SECRET || "";
if (!process.env.OPENAI_API_KEY) {
  console.warn("[WARN] OPENAI_API_KEY is missing in env. OpenAI calls will fail.");
}
if (!SHARED_SECRET) {
  console.warn("[WARN] AI_SHARED_SECRET is missing in env. /generate will 401.");
}

// 读取 SOP（如果文件不存在会直接抛错，便于你立刻发现）
const SOP_TEXT = fs.readFileSync("./sop_ai.md", "utf8");

// ---------- Health endpoints ----------
app.get("/", (req, res) => res.status(200).send("AudioSpare AI Server OK"));

app.get("/health", (req, res) => res.status(200).json({ ok: true }));

// 验证“Node 是否真的在走代理”
app.get("/ip", async (req, res) => {
  try {
    const r = await fetch("https://api.ipify.org?format=json", { dispatcher });
    const t = await r.text();
    res.status(200).send(t);
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.get("/version", (req, res) => {
  res.status(200).json({
    ok: true,
    node: process.version,
    has_openai_key: Boolean(process.env.OPENAI_API_KEY),
    has_shared_secret: Boolean(SHARED_SECRET),
    sop_bytes: SOP_TEXT.length,
    proxy_url: PROXY_URL,
  });
});

// 用于判断：OpenAI 连接是否通（不走 SOP，不走检索）
app.get("/ping-openai", async (req, res) => {
  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 120_000); // 设置为 120秒（可根据需要调整）

    const resp = await openai.responses.create(
      {
        model: "gpt-4.1-mini",
        input: "Reply with exactly: OK",
        max_output_tokens: 20,
      },
      { signal: controller.signal }
    );

    clearTimeout(t);
    res.status(200).json({ ok: true, output: (resp.output_text || "").trim() });
  } catch (e) {
    const msg = String(e?.message || e);
    const code = msg.includes("aborted") || msg.includes("AbortError") ? 504 : 500;
    res.status(code).json({ ok: false, error: msg });
  }
});

// ---------- Retrieval ----------
// 优化：限制返回的 snippets 数量，减少数据量
function retrieveSnippets(query) {
  const q = (query || "").toLowerCase();

  const buckets = [
    { patterns: ["shipping", "delivery", "ship", "options"], tags: ["PRE-SALE.SHIPPING"] },
    { patterns: ["return", "refund", "label", "postage"], tags: ["AFTERSALE.RETURN-LABEL", "AFTERSALE.WRONG-MODEL"] },
    { patterns: ["pair", "connect", "no sound", "mismatched", "orange"], tags: ["PAIRING.GENERAL", "CASE.ORANGE-LIGHT"] },
    { patterns: ["original", "genuine", "oem", "warranty", "real"], tags: ["AUTHENTICITY.ORIGINAL", "AUTHENTICITY.REPLACEMENT"] },
    { patterns: ["cable", "micro usb", "lightning"], tags: ["PRE-SALE.CABLE"] },
  ];

  const matched = new Set(["HARD-RULES", "PRODUCT-TYPE-DETECTION", "TONE.GLOBAL"]);
  for (const b of buckets) {
    if (b.patterns.some((p) => q.includes(p))) b.tags.forEach((t) => matched.add(t));
  }

  // 你的 SOP 分块用 "\n---\n" 分隔
  const blocks = SOP_TEXT.split("\n---\n");

  const picked = blocks.filter((bl) => {
    for (const m of matched) {
      if (bl.includes(`## [${m}]`)) return true;
      const idGuess = m.toLowerCase().replaceAll("-", ".");
      if (bl.includes(`id: ${idGuess}`)) return true;
    }
    return false;
  });

  // 兜底：至少给硬规则 + 语气
  const fallback = blocks.filter(
    (bl) => bl.includes("## [HARD-RULES]") || bl.includes("## [TONE.GLOBAL]")
  );

  // 减少上下文：最多 3 块（显著降低超时）
  return (picked.length ? picked : fallback).slice(0, 3);
}

function buildSystem() {
  return `
You are AudioSpare customer support.

You MUST follow the SOP Knowledge Base rules below.
- Always apply [HARD-RULES] with highest priority.
- If product_type is unknown, ask clarifying questions (order number/model) before concluding.
- Reply should be ready to paste into chat.
- Keep it concise, professional, helpful.
`.trim();
}

// ---------- Main generate ----------
app.post("/generate", async (req, res) => {
  const startedAt = Date.now();
  const rid = Math.random().toString(36).slice(2, 8);

  try {
    console.log(`[${rid}] /generate hit`);

    // 简单鉴权：扩展必须带 X-AI-SECRET
    const secret = req.header("X-AI-SECRET") || "";
    if (!SHARED_SECRET || secret !== SHARED_SECRET) {
      console.log(`[${rid}] unauthorized`);
      return res.status(401).json({ error: "Unauthorized" });
    }

    // 兼容两种字段名：visitor_message / lastMessage
    const visitor_message =
      String(req.body?.visitor_message || "").trim() ||
      String(req.body?.lastMessage || "").trim();

    const page_url = String(req.body?.page_url || req.body?.pageUrl || "").trim();

    if (!visitor_message) {
      console.log(`[${rid}] missing visitor_message`);
      return res.status(400).json({ error: "visitor_message (or lastMessage) required" });
    }

    console.log(`[${rid}] message len=${visitor_message.length}`);

    const snippets = retrieveSnippets(visitor_message);
    console.log(`[${rid}] snippets blocks=${snippets.length}`);

    const input = [
      { role: "system", content: buildSystem() },
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: `Chat source: Chatway\nPage: ${page_url}\n\nVisitor message:\n${visitor_message}`,
          },
          {
            type: "input_text",
            text: `\n\nSOP Knowledge Base (relevant snippets):\n\n${snippets.join("\n---\n")}`,
          },
        ],
      },
    ];

    // OpenAI 调用：60 秒超时（你现在网络环境下 25 秒容易误杀）
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 60_000);  // 设置为 60秒（根据需要调整）

    console.log(`[${rid}] calling OpenAI...`);
    let resp;
    try {
      resp = await openai.responses.create(
        {
          model: "gpt-4.1-mini",
          input,
          max_output_tokens: 300,
        },
        { signal: controller.signal }
      );
    } finally {
      clearTimeout(t);
    }

    console.log(`[${rid}] OpenAI returned`);

    const reply = (resp.output_text || "").trim();
    if (!reply) {
      console.log(`[${rid}] empty model reply`);
      return res.status(500).json({ error: "Empty model reply" });
    }

    const ms = Date.now() - startedAt;
    console.log(`[${rid}] done in ${ms}ms`);

    // 返回 reply 字段，方便扩展直接 data.reply 回填
    res.json({
      reply,
      reply_to_customer: reply,
      risk: { requires_human_review: false, tags: [] },
    });
  } catch (e) {
    const msg = String(e?.message || e);
    const isTimeout = msg.includes("aborted") || msg.includes("AbortError");
    const code = isTimeout ? 504 : 500;
    console.error(`[${rid}] error:`, msg);
    return res.status(code).json({ error: isTimeout ? "OpenAI request timeout" : msg });
  }
});

app.listen(8787, "127.0.0.1", () => {
  console.log("AI server running: http://localhost:8787");
});
