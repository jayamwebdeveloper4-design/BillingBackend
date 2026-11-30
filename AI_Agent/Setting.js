const { GoogleGenAI } = require("@google/genai");
const fs = require("fs");
const path = require("path");
const XLSX = require("xlsx");
require("dotenv").config();

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
});

const MODEL = process.env.MODEL || "gemini-3.8-flash";
const CHUNK_SIZE = Number(process.env.CHUNK_SIZE) || 30;

const SCHEMA_PROMPT = `You are a smart data-mapping AI for JayamBillings (MongoDB).
The input file may have ANY structure, nested objects, or different column/header names.
Automatically understand the meaning of all fields and map every record into this exact MongoDB JSON format (omit any collection with no records):

{
  "customers": [
    {
      "name": "string (required)",
      "phone": ["string"],
      "email": ["string"],
      "country": "string (default India)",
      "state": "Tamil Nadu | Other State",
      "gstin": "string",
      "address": "string (required)",
      "contactPerson": "string",
      "notes": "string"
    }
  ],
  "products": [
    {
      "name": "string (category name)",
      "subCategories": [
        {
          "name": "string (sub-category / variant name)",
          "oneTimePayment": false,
          "hasRenewal": true,
          "costPrice": 0,
          "costPriceRenewal": 0,
          "sellerPrice": 0,
          "sellerPriceRenewal": 0
        }
      ]
    }
  ],
  "orders": [
    {
      "customerName": "string (matching customer name)",
      "orderDate": "YYYY-MM-DD",
      "domainUrl": "string",
      "totalPrice": 0,
      "paymentStatus": "Unpaid | Partially Paid | Fully Paid",
      "startDate": "YYYY-MM-DD or empty string",
      "endDate": "YYYY-MM-DD or empty string"
    }
  ],
  "customerProducts": [
    {
      "customerName": "string (matching customer name)",
      "domainUrl": "string",
      "product": "string",
      "variant": "string",
      "price": 0,
      "quantity": 1,
      "billingCycle": "yearly | monthly",
      "oneTimePayment": false,
      "startDate": "YYYY-MM-DD or empty string",
      "endDate": "YYYY-MM-DD or empty string",
      "paymentHistory": [
        {
          "date": "YYYY-MM-DD",
          "amount": 0,
          "withGst": false,
          "gstvalue": 0,
          "paymentStage": "advance | mid | final | full",
          "stageNumber": 1,
          "description": "string",
          "tdsAmount": 0,
          "invoiceNo": "string"
        }
      ],
      "renewalHistory": [
        {
          "invoiceNo": "string",
          "cycleNumber": 1,
          "startDate": "YYYY-MM-DD",
          "endDate": "YYYY-MM-DD",
          "totalAmount": 0,
          "paidAmount": 0,
          "paymentStatus": "Unpaid | Partially Paid | Paid",
          "renewalStatus": "upcoming | active | complete",
          "paymentStages": [
            {
              "payDate": "YYYY-MM-DD",
              "stage": "advance | mid | final | full",
              "stageNumber": 1,
              "amount": 0,
              "withGst": false,
              "gstvalue": 0,
              "description": "string"
            }
          ]
        }
      ]
    }
  ],
  "expenses": [
    {
      "title": "string",
      "amount": 0,
      "date": "YYYY-MM-DD",
      "category": "string",
      "description": "string"
    }
  ]
}

Rules:
- Infer mappings automatically regardless of header/key names or nesting.
- Map EVERY row/record in the input. Never skip, summarize, or truncate records.
- Ensure "phone" and "email" are always arrays of strings.
- Ensure "state" is strictly "Tamil Nadu" or "Other State".
- Ensure orders "paymentStatus" is strictly "Unpaid", "Partially Paid", or "Fully Paid".
- Ensure renewalHistory "paymentStatus" is strictly "Unpaid", "Partially Paid", or "Paid".
- Ensure renewalHistory "renewalStatus" is strictly "upcoming", "active", or "complete".
- Ensure "paymentStage" and "stage" are strictly "advance", "mid", "final", or "full" (lowercase).
- Use the SAME customerName spelling everywhere for the same customer.
- Include all payment records in "paymentHistory" and any past/current/upcoming renewal cycles in "renewalHistory" when present in the input.
- Return ONLY valid JSON (no markdown, no explanation).`;

function cleanJsonText(text) {
    return String(text || "")
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/i, "")
        .trim();
}

function makeAbortError() {
    const err = new Error("AI analysis cancelled by user.");
    err.name = "AbortError";
    err.isAborted = true;
    return err;
}

function assertNotAborted(signal) {
    if (signal?.aborted) throw makeAbortError();
}

const sleep = (ms, signal) =>
    new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(makeAbortError());
        const onAbort = () => {
            clearTimeout(timer);
            reject(makeAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });

function isRetryable(err) {
    if (err?.name === "AbortError" || err?.isAborted) return false;
    const msg = String(err?.message || err);
    return (
        [429, 500, 502, 503, 504].includes(err?.status || err?.code) ||
        /UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand|deadline|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg)
    );
}

const MAX_RETRIES = Number(process.env.MAX_RETRIES) || 6;
const FALLBACK_MODEL = process.env.FALLBACK_MODEL || "";

async function callAI(contents, label = "", signal = null) {
    let lastErr;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        assertNotAborted(signal);
        // after 3 failed attempts, switch to fallback model if one is configured
        const model = FALLBACK_MODEL && attempt > 3 ? FALLBACK_MODEL : MODEL;
        try {
            const aiPromise = ai.models.generateContent({
                model,
                contents,
                config: {
                    responseMimeType: "application/json",
                    temperature: 0,
                    maxOutputTokens: 65536,
                    ...(signal ? { abortSignal: signal } : {})
                }
            });

            const response = signal
                ? await new Promise((resolve, reject) => {
                      if (signal.aborted) return reject(makeAbortError());
                      const onAbort = () => reject(makeAbortError());
                      signal.addEventListener("abort", onAbort, { once: true });
                      aiPromise.then(
                          (res) => {
                              signal.removeEventListener("abort", onAbort);
                              resolve(res);
                          },
                          (err) => {
                              signal.removeEventListener("abort", onAbort);
                              reject(err);
                          }
                      );
                  })
                : await aiPromise;

            assertNotAborted(signal);

            const raw = cleanJsonText(response.text);
            try {
                return JSON.parse(raw);
            } catch (parseErr) {
                // truncated / invalid JSON: retry (temperature 0 may still vary), then give up
                lastErr = new Error(
                    `AI returned invalid/truncated JSON${label ? ` for ${label}` : ""}. ` +
                        `Reduce CHUNK_SIZE and retry. (${parseErr.message})`
                );
                if (attempt >= 2) throw lastErr;
            }
        } catch (err) {
            if (signal?.aborted || err?.name === "AbortError" || err?.isAborted) {
                throw makeAbortError();
            }
            if (err === lastErr) throw err;
            lastErr = err;
            if (!isRetryable(err) || attempt === MAX_RETRIES) throw err;
        }

        const wait = Math.min(60000, 3000 * 2 ** (attempt - 1)); // 3s, 6s, 12s, 24s, 48s, 60s
        console.warn(
            `⚠️ ${label || "AI call"} failed (attempt ${attempt}/${MAX_RETRIES}). Retrying in ${wait / 1000}s...`
        );
        await sleep(wait, signal);
    }

    throw lastErr;
}

/**
 * Merge AI result chunks and remove duplicates (customers / products).
 */
function mergeResults(acc, part) {
    for (const key of Object.keys(part || {})) {
        if (!Array.isArray(part[key])) continue;
        acc[key] = (acc[key] || []).concat(part[key]);
    }
    return acc;
}

function dedupeResult(result) {
    // customers by name
    if (Array.isArray(result.customers)) {
        const map = new Map();
        for (const c of result.customers) {
            if (!c?.name) continue;
            const key = String(c.name).trim().toLowerCase();
            if (!map.has(key)) {
                map.set(key, c);
            } else {
                const old = map.get(key);
                old.phone = [...new Set([...(old.phone || []), ...(c.phone || [])])];
                old.email = [...new Set([...(old.email || []), ...(c.email || [])])];
                for (const f of ["gstin", "address", "contactPerson", "notes", "state"]) {
                    if (!old[f] && c[f]) old[f] = c[f];
                }
            }
        }
        result.customers = [...map.values()];
    }

    // products by name, merge subCategories by name
    if (Array.isArray(result.products)) {
        const map = new Map();
        for (const p of result.products) {
            if (!p?.name) continue;
            const key = String(p.name).trim().toLowerCase();
            if (!map.has(key)) {
                map.set(key, { ...p, subCategories: [...(p.subCategories || [])] });
            } else {
                const old = map.get(key);
                const subKeys = new Set(
                    old.subCategories.map((s) => String(s?.name ?? s).trim().toLowerCase())
                );
                for (const s of p.subCategories || []) {
                    const sk = String(s?.name ?? s).trim().toLowerCase();
                    if (!subKeys.has(sk)) {
                        old.subCategories.push(s);
                        subKeys.add(sk);
                    }
                }
            }
        }
        result.products = [...map.values()];
    }

    // customerProducts: rows of the same product can come from different chunks/sheets
    // (e.g. Customer Products, Payment History, Renewal History). Merge them into one.
    if (Array.isArray(result.customerProducts)) {
        const low = (v) => String(v || "").trim().toLowerCase();
        const fill = (target, src) => {
            for (const k of Object.keys(src)) {
                if (Array.isArray(src[k]) || typeof src[k] === "object") continue;
                if (!target[k] && src[k]) target[k] = src[k];
            }
        };
        const map = new Map();

        for (const cp of result.customerProducts) {
            if (!cp) continue;
            const key = [cp.customerName, cp.domainUrl, cp.product, cp.variant].map(low).join("|");
            if (!map.has(key)) {
                map.set(key, {
                    ...cp,
                    paymentHistory: [...(cp.paymentHistory || [])],
                    renewalHistory: [...(cp.renewalHistory || [])]
                });
                continue;
            }
            const old = map.get(key);
            fill(old, cp);

            const payKeys = new Set(
                old.paymentHistory.map((p) => `${p.date}|${p.amount}|${p.paymentStage}`)
            );
            for (const p of cp.paymentHistory || []) {
                const k = `${p.date}|${p.amount}|${p.paymentStage}`;
                if (!payKeys.has(k)) {
                    old.paymentHistory.push(p);
                    payKeys.add(k);
                }
            }

            for (const r of cp.renewalHistory || []) {
                const cycle = old.renewalHistory.find(
                    (x) =>
                        (r.cycleNumber && x.cycleNumber === r.cycleNumber) ||
                        (r.startDate && x.startDate === r.startDate && x.endDate === r.endDate)
                );
                if (!cycle) {
                    old.renewalHistory.push({ ...r, paymentStages: [...(r.paymentStages || [])] });
                    continue;
                }
                fill(cycle, r);
                cycle.paymentStages = cycle.paymentStages || [];
                const sKeys = new Set(
                    cycle.paymentStages.map((s) => `${s.payDate}|${s.amount}|${s.stage}`)
                );
                for (const s of r.paymentStages || []) {
                    const k = `${s.payDate}|${s.amount}|${s.stage}`;
                    if (!sKeys.has(k)) {
                        cycle.paymentStages.push(s);
                        sKeys.add(k);
                    }
                }
            }
        }
        result.customerProducts = [...map.values()];
    }

    return result;
}

function chunkArray(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}

async function analyzeFileToJson(
    filePath = process.argv[2] || path.join(__dirname, "MS_City_Pvt_Dummy_Data.xlsx"),
    options = {}
) {
    const signal = options?.signal || null;
    assertNotAborted(signal);

    if (!fs.existsSync(filePath)) {
        throw new Error(`File not found: ${filePath}`);
    }

    const ext = path.extname(filePath).toLowerCase();
    let result = {};

    if (ext === ".pdf") {
        const pdfBase64 = fs.readFileSync(filePath, { encoding: "base64" });
        const contents = [
            { text: SCHEMA_PROMPT },
            { inlineData: { mimeType: "application/pdf", data: pdfBase64 } }
        ];
        result = await callAI(contents, "PDF", signal);
    } else if ([".xlsx", ".xls", ".csv"].includes(ext)) {
        const workbook = XLSX.readFile(filePath, { cellDates: true });

        for (const sheetName of workbook.SheetNames) {
            assertNotAborted(signal);
            const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], {
                raw: false,
                dateNF: "yyyy-mm-dd",
                defval: ""
            });
            if (!rows.length) continue;

            const chunks = chunkArray(rows, CHUNK_SIZE);
            for (let i = 0; i < chunks.length; i++) {
                assertNotAborted(signal);
                const label = `sheet "${sheetName}" chunk ${i + 1}/${chunks.length}`;
                console.log(`Processing ${label} (${chunks[i].length} rows)...`);
                const contents =
                    `${SCHEMA_PROMPT}\n\nSheet name: ${sheetName}\n` +
                    `Input Data:\n${JSON.stringify(chunks[i])}`;
                const part = await callAI(contents, label, signal);
                mergeResults(result, part);
            }
        }
    } else if (ext === ".json") {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));

        if (Array.isArray(parsed)) {
            const chunks = chunkArray(parsed, CHUNK_SIZE);
            for (let i = 0; i < chunks.length; i++) {
                assertNotAborted(signal);
                const label = `json chunk ${i + 1}/${chunks.length}`;
                console.log(`Processing ${label}...`);
                const contents = `${SCHEMA_PROMPT}\n\nInput Data:\n${JSON.stringify(chunks[i])}`;
                mergeResults(result, await callAI(contents, label, signal));
            }
        } else {
            // object with keys (e.g. { customers: [...], orders: [...] }) -> chunk per key
            for (const key of Object.keys(parsed)) {
                assertNotAborted(signal);
                const value = parsed[key];
                if (Array.isArray(value)) {
                    const chunks = chunkArray(value, CHUNK_SIZE);
                    for (let i = 0; i < chunks.length; i++) {
                        assertNotAborted(signal);
                        const label = `json "${key}" chunk ${i + 1}/${chunks.length}`;
                        console.log(`Processing ${label}...`);
                        const contents =
                            `${SCHEMA_PROMPT}\n\nKey name: ${key}\n` +
                            `Input Data:\n${JSON.stringify({ [key]: chunks[i] })}`;
                        mergeResults(result, await callAI(contents, label, signal));
                    }
                } else {
                    const label = `json "${key}"`;
                    const contents = `${SCHEMA_PROMPT}\n\nInput Data:\n${JSON.stringify({ [key]: value })}`;
                    mergeResults(result, await callAI(contents, label, signal));
                }
            }
        }
    } else {
        throw new Error(`Unsupported file type "${ext}". Use .xlsx, .xls, .csv, .pdf, or .json`);
    }

    assertNotAborted(signal);
    result = dedupeResult(result);

    const outputPath = path.join(__dirname, "output.json");
    fs.writeFileSync(outputPath, JSON.stringify(result, null, 2));
    console.log(`Saved AI-extracted JSON to ${outputPath}`);

    const counts = Object.fromEntries(
        Object.entries(result).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])
    );
    console.log("Extracted counts:", counts);

    return result;
}

async function main() {
    try {
        const resultJson = await analyzeFileToJson();
        console.log(JSON.stringify(resultJson, null, 2));
    } catch (error) {
        console.error("Gemini Error:", error.message);
    }
}

if (require.main === module) {
    main();
}

module.exports = { analyzeFileToJson, analyzeExcelToJson: analyzeFileToJson };