const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const connectDB = require("../config/db");
const Customer = require("../models/Customer");
const Order = require("../models/Order");
const CustomerProduct = require("../models/CustomerProduct");
const Product = require("../models/Product");
const Expense = require("../models/Expenses");
const { analyzeFileToJson } = require("./Setting");

/* ----------------------------- helpers ----------------------------- */

function escapeRegex(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function exactInsensitive(val) {
    return new RegExp(`^${escapeRegex(String(val).trim())}$`, "i");
}

function normalizeArray(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val.map((v) => String(v).trim()).filter(Boolean);
    return String(val)
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean);
}

/**
 * Normalize Excel serial, DD/MM/YYYY, DD-MM-YYYY, ISO timestamps, or YYYY-MM-DD into YYYY-MM-DD.
 */
function normalizeDate(val) {
    if (!val) return "";
    const s = String(val).trim();
    if (!s) return "";

    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);

    // Excel serial date (e.g. 45123)
    if (/^\d{5}(\.\d+)?$/.test(s)) {
        const d = new Date(Math.round((Number(s) - 25569) * 86400 * 1000));
        if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10);
    }

    const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
    if (dmy) {
        const [, d, m, y] = dmy;
        return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
    }

    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) {
        return parsed.toISOString().slice(0, 10);
    }
    return s;
}

function normalizeStage(stage) {
    const val = String(stage || "full").trim().toLowerCase();
    return ["advance", "mid", "final", "full"].includes(val) ? val : "full";
}

function normalizePaymentHistory(list) {
    if (!Array.isArray(list)) return [];
    return list.map((p, idx) => ({
        date: normalizeDate(p.date) || new Date().toISOString().slice(0, 10),
        amount: Number(p.amount) || 0,
        withGst: Boolean(p.withGst),
        gstvalue: Number(p.gstvalue) || 0,
        paymentStage: normalizeStage(p.paymentStage || p.stage),
        stageNumber: Number(p.stageNumber) || idx + 1,
        description: p.description || "",
        tdsAmount: Math.max(0, Number(p.tdsAmount) || 0),
        renewalSellingPrice: p.renewalSellingPrice ?? null,
        renewalCostPrice: p.renewalCostPrice ?? null,
        invoiceNo: p.invoiceNo || ""
    }));
}

function normalizeRenewalHistory(list) {
    if (!Array.isArray(list)) return [];
    return list.map((r, idx) => {
        const payStatus =
            r.paymentStatus === "Fully Paid" || r.paymentStatus === "Paid"
                ? "Paid"
                : r.paymentStatus === "Partially Paid"
                  ? "Partially Paid"
                  : "Unpaid";
        const renStatus = ["upcoming", "active", "complete"].includes(r.renewalStatus)
            ? r.renewalStatus
            : "active";

        return {
            invoiceNo: r.invoiceNo || "",
            cycleNumber: Number(r.cycleNumber) || idx + 1,
            startDate: normalizeDate(r.startDate),
            endDate: normalizeDate(r.endDate),
            totalAmount: Number(r.totalAmount) || 0,
            paidAmount: Math.max(0, Number(r.paidAmount) || 0),
            paymentStatus: payStatus,
            renewalStatus: renStatus,
            paymentStages: Array.isArray(r.paymentStages)
                ? r.paymentStages.map((s, sIdx) => ({
                      payDate:
                          normalizeDate(s.payDate || s.date) ||
                          new Date().toISOString().slice(0, 10),
                      stage: normalizeStage(s.stage || s.paymentStage),
                      stageNumber: Number(s.stageNumber) || sIdx + 1,
                      amount: Number(s.amount) || 0,
                      withGst: Boolean(s.withGst),
                      gstvalue: Number(s.gstvalue) || 0,
                      description: s.description || ""
                  }))
                : []
        };
    });
}

// Payment identity = date + amount + stage (so 2 payments on the same day are both kept)
const paymentKey = (p) =>
    `${normalizeDate(p.date)}|${Number(p.amount) || 0}|${normalizeStage(p.paymentStage || p.stage)}`;

const stageKey = (s) =>
    `${normalizeDate(s.payDate)}|${Number(s.amount) || 0}|${normalizeStage(s.stage)}`;

/**
 * Merge incoming paymentHistory & renewalHistory into an existing CustomerProduct
 * so existing records are not duplicated.
 */
function mergePaymentAndRenewalHistory(existing, incomingPayments, incomingRenewals) {
    let changed = false;

    if (!Array.isArray(existing.paymentHistory)) existing.paymentHistory = [];
    if (!Array.isArray(existing.renewalHistory)) existing.renewalHistory = [];

    const existingPayKeys = new Set(existing.paymentHistory.map(paymentKey));
    for (const p of incomingPayments) {
        const key = paymentKey(p);
        if (!existingPayKeys.has(key)) {
            existing.paymentHistory.push(p);
            existingPayKeys.add(key);
            changed = true;
        }
    }

    for (const r of incomingRenewals) {
        const existingCycle = existing.renewalHistory.find(
            (c) =>
                (normalizeDate(c.startDate) === r.startDate &&
                    normalizeDate(c.endDate) === r.endDate) ||
                c.cycleNumber === r.cycleNumber
        );

        if (!existingCycle) {
            existing.renewalHistory.push(r);
            changed = true;
        } else if (Array.isArray(r.paymentStages) && r.paymentStages.length > 0) {
            if (!Array.isArray(existingCycle.paymentStages)) existingCycle.paymentStages = [];
            const stageKeys = new Set(existingCycle.paymentStages.map(stageKey));
            for (const s of r.paymentStages) {
                const sKey = stageKey(s);
                if (!stageKeys.has(sKey)) {
                    existingCycle.paymentStages.push(s);
                    stageKeys.add(sKey);
                    changed = true;
                }
            }
        }
    }

    return changed;
}

function normalizeSubCategories(list, customerProducts = []) {
    if (!Array.isArray(list)) return [];
    return list
        .map((sub) => {
            const raw =
                typeof sub === "string"
                    ? { name: sub.trim() }
                    : sub && typeof sub === "object" && sub.name
                      ? { ...sub, name: String(sub.name).trim() }
                      : null;
            if (!raw || !raw.name) return null;

            // Fallback: infer sellerPrice / renewal from matching customerProducts if AI omitted prices
            const matchedCp = customerProducts.find(
                (cp) =>
                    String(cp.variant || "").trim().toLowerCase() === raw.name.toLowerCase()
            );

            const sellerPrice =
                Number(raw.sellerPrice) || Number(raw.price) || Number(matchedCp?.price) || 0;
            const costPrice = Number(raw.costPrice) || 0;
            const oneTimePayment = Boolean(
                raw.oneTimePayment ?? matchedCp?.oneTimePayment ?? false
            );
            const hasRenewal =
                raw.hasRenewal !== undefined ? Boolean(raw.hasRenewal) : !oneTimePayment;
            const sellerPriceRenewal = hasRenewal
                ? Number(raw.sellerPriceRenewal ?? sellerPrice) || 0
                : 0;
            const costPriceRenewal = hasRenewal
                ? Number(raw.costPriceRenewal ?? costPrice) || 0
                : 0;

            return {
                name: raw.name,
                oneTimePayment,
                hasPlan: Boolean(raw.hasPlan),
                hasRenewal,
                costPrice,
                costPriceRenewal,
                sellerPrice,
                sellerPriceRenewal
            };
        })
        .filter(Boolean);
}

/* ------------------ product matching (DB products only) ------------------ */

const normText = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function levenshtein(a, b) {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 1; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            dp[i][j] = Math.min(
                dp[i - 1][j] + 1,
                dp[i][j - 1] + 1,
                dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
            );
        }
    }
    return dp[a.length][b.length];
}

/**
 * Find the best match for `name` from `candidates` (array of strings).
 * Order: exact -> normalized exact -> contains -> similarity >= 0.8
 */
function findBestMatch(name, candidates) {
    const target = normText(name);
    if (!target) return null;

    const norm = candidates.map((c) => ({ raw: c, n: normText(c) })).filter((c) => c.n);

    let hit = norm.find((c) => c.n === target);
    if (hit) return hit.raw;

    const contains = norm.filter((c) => c.n.includes(target) || target.includes(c.n));
    if (contains.length === 1) return contains[0].raw;
    if (contains.length > 1) {
        // closest length wins
        contains.sort((x, y) => Math.abs(x.n.length - target.length) - Math.abs(y.n.length - target.length));
        return contains[0].raw;
    }

    let best = null;
    let bestScore = 0;
    for (const c of norm) {
        const score = 1 - levenshtein(target, c.n) / Math.max(target.length, c.n.length);
        if (score > bestScore) {
            bestScore = score;
            best = c.raw;
        }
    }
    return bestScore >= 0.8 ? best : null;
}

/**
 * Fields the app needs on CustomerProduct for renewal products
 * (productType, cycleCount, renewalStatus, renewal prices, billingCycle...).
 */
function deriveProductFields(item, sub, renewals) {
    const isRenewal = sub
        ? Boolean(sub.hasRenewal) && !sub.oneTimePayment
        : !item.oneTimePayment && renewals.length > 0;

    const sorted = [...renewals].sort((a, b) => a.cycleNumber - b.cycleNumber);
    const current = sorted.find((r) => r.renewalStatus === "active");
    const last = sorted[sorted.length - 1];

    return {
        productType: isRenewal ? "Renewal" : "OneTime",
        oneTimePayment: !isRenewal,
        billingCycle: ["yearly", "monthly"].includes(item.billingCycle) ? item.billingCycle : "yearly",
        cycleCount: isRenewal ? Math.max(renewals.length, 1) : 1,
        renewalStatus: isRenewal ? (current || last)?.renewalStatus || "active" : "active",
        costPrice: Number(item.costPrice) || Number(sub?.costPrice) || 0,
        sellerPriceRenewal: isRenewal ? Number(sub?.sellerPriceRenewal) || null : null,
        costPriceRenewal: isRenewal ? Number(sub?.costPriceRenewal) || null : null
    };
}

async function loadInputData(inputPath) {
    const targetFile = inputPath || path.join(__dirname, "MS_City_Pvt_Dummy_Data.xlsx");

    if (!fs.existsSync(targetFile)) {
        throw new Error(`Input file not found: ${targetFile}`);
    }

    console.log(`Running Gemini AI extraction on: ${targetFile}`);
    return analyzeFileToJson(targetFile);
}

async function insertInBatches(Model, docs, batchSize = 500) {
    for (let i = 0; i < docs.length; i += batchSize) {
        const chunk = docs.slice(i, i + batchSize);
        await Model.insertMany(chunk, { ordered: false });
    }
}

async function bulkWriteInBatches(Model, ops, batchSize = 500) {
    for (let i = 0; i < ops.length; i += batchSize) {
        const chunk = ops.slice(i, i + batchSize);
        await Model.bulkWrite(chunk, { ordered: false });
    }
}

/* --------------------------- main DB sync --------------------------- */

async function appendToDatabase(data = {}) {
    const summary = {
        added: { products: 0, customers: 0, orders: 0, customerProducts: 0, expenses: 0 },
        updated: { products: 0, customerProducts: 0 },
        skipped: { products: 0, customers: 0, orders: 0, customerProducts: 0, expenses: 0 }
    };

    const customersInput = Array.isArray(data.customers) ? data.customers : [];
    const ordersInput = Array.isArray(data.orders) ? data.orders : [];
    const cpInput = Array.isArray(data.customerProducts) ? data.customerProducts : [];
    const expensesInput = Array.isArray(data.expenses) ? data.expenses : [];

    const customerMap = new Map(); // key: id or lowercase name -> ObjectId
    const orderMap = new Map(); // key: orderId OR `${customerId}|${domain}` -> ObjectId
    const customerOrdersMap = new Map(); // customerId -> [{_id, orderDate, startDate, domainUrl}]

    // 1. Products: NOT created. Products already exist in DB; load once & memoize matching.
    const dbProducts = await Product.find({}).select("name subCategories").lean();
    const dbProductMap = new Map(dbProducts.map((p) => [p.name, p]));
    const dbProductNames = dbProducts.map((p) => p.name).filter(Boolean);
    const unmatchedProducts = new Set();
    const matchCache = new Map();

    function matchProduct(productRaw, variantRaw) {
        const cacheKey = `${productRaw}\u0000${variantRaw}`;
        if (matchCache.has(cacheKey)) return matchCache.get(cacheKey);

        const matchedName = findBestMatch(productRaw, dbProductNames);
        let result;
        if (!matchedName) {
            result = { product: productRaw, variant: variantRaw, sub: null, matched: false };
        } else {
            const dbProduct = dbProductMap.get(matchedName);
            const subCats = dbProduct?.subCategories || [];
            const subNames = subCats
                .map((s) => (typeof s === "string" ? s : s?.name))
                .filter(Boolean);
            const matchedVariant = variantRaw ? findBestMatch(variantRaw, subNames) : null;
            const sub = subCats.find((x) => x && x.name === matchedVariant) || null;
            result = {
                product: matchedName,
                variant: matchedVariant || variantRaw,
                sub,
                matched: true
            };
        }

        matchCache.set(cacheKey, result);
        return result;
    }

    // 2. Customers (1 bulk read + O(1) Map lookup + batched insertMany)
    const custIdsToFetch = new Set();
    const custEmailsToFetch = new Set();
    const custPhonesToFetch = new Set();
    const custNamesToFetch = new Set();

    for (const item of customersInput) {
        if (!item?.name) continue;
        if (item._id && mongoose.Types.ObjectId.isValid(item._id)) custIdsToFetch.add(String(item._id));
        for (const e of normalizeArray(item.email)) custEmailsToFetch.add(e.toLowerCase());
        for (const p of normalizeArray(item.phone)) custPhonesToFetch.add(p);
        custNamesToFetch.add(item.name.trim());
    }
    for (const item of [...ordersInput, ...cpInput]) {
        if (item?.customerId && mongoose.Types.ObjectId.isValid(item.customerId)) {
            custIdsToFetch.add(String(item.customerId));
        }
        if (item?.customerName) custNamesToFetch.add(String(item.customerName).trim());
    }

    const custOr = [];
    if (custIdsToFetch.size) custOr.push({ _id: { $in: [...custIdsToFetch] } });
    if (custEmailsToFetch.size) custOr.push({ email: { $in: [...custEmailsToFetch] } });
    if (custPhonesToFetch.size) custOr.push({ phone: { $in: [...custPhonesToFetch] } });
    if (custNamesToFetch.size) {
        custOr.push({ name: { $in: [...custNamesToFetch].map(exactInsensitive) } });
    }

    const existingCustomers = custOr.length
        ? await Customer.find({ $or: custOr }).select("_id name email phone").lean()
        : [];

    const custById = new Map();
    const custByEmail = new Map();
    const custByPhone = new Map();
    const custByName = new Map();

    function indexCustomer(c) {
        custById.set(String(c._id), c._id);
        if (c.name) {
            const lowerName = c.name.trim().toLowerCase();
            custByName.set(lowerName, c._id);
            customerMap.set(lowerName, c._id);
        }
        for (const e of c.email || []) custByEmail.set(String(e).toLowerCase(), c._id);
        for (const p of c.phone || []) custByPhone.set(String(p), c._id);
    }

    for (const c of existingCustomers) indexCustomer(c);

    const newCustomers = [];
    for (const item of customersInput) {
        if (!item?.name) continue;
        const emails = normalizeArray(item.email).map((e) => e.toLowerCase());
        const phones = normalizeArray(item.phone);
        const trimmedName = item.name.trim();
        const lowerName = trimmedName.toLowerCase();

        let matchedId =
            (item._id && custById.get(String(item._id))) ||
            emails.map((e) => custByEmail.get(e)).find(Boolean) ||
            phones.map((p) => custByPhone.get(p)).find(Boolean) ||
            custByName.get(lowerName) ||
            null;

        if (!matchedId) {
            matchedId =
                item._id && mongoose.Types.ObjectId.isValid(item._id)
                    ? new mongoose.Types.ObjectId(item._id)
                    : new mongoose.Types.ObjectId();

            const doc = {
                _id: matchedId,
                name: trimmedName,
                phone: phones.length ? phones : ["0000000000"],
                email: emails.length ? emails : ["unknown@example.com"],
                country: item.country || "India",
                state: item.state === "Other State" ? "Other State" : "Tamil Nadu",
                gstin: item.gstin || "",
                address: item.address || "N/A",
                contactPerson: item.contactPerson || "",
                notes: item.notes || ""
            };
            newCustomers.push(doc);
            indexCustomer(doc);
            summary.added.customers++;
        } else {
            summary.skipped.customers++;
        }

        if (item._id) customerMap.set(String(item._id), matchedId);
        customerMap.set(lowerName, matchedId);
    }

    await insertInBatches(Customer, newCustomers);

    function resolveCustomerIdSync(item) {
        if (item.customerId && customerMap.has(String(item.customerId))) {
            return customerMap.get(String(item.customerId));
        }
        const name = String(item.customerName || "").trim();
        if (name && customerMap.has(name.toLowerCase())) {
            return customerMap.get(name.toLowerCase());
        }
        if (item.customerId && custById.has(String(item.customerId))) {
            return custById.get(String(item.customerId));
        }
        if (item.customerId && mongoose.Types.ObjectId.isValid(item.customerId)) {
            return new mongoose.Types.ObjectId(item.customerId);
        }
        return null;
    }

    // 3. Orders (1 bulk read + O(1) Map lookup + batched insertMany)
    const orderCustomerIds = new Set();
    const orderIdsToFetch = new Set();
    for (const item of ordersInput) {
        const cId = resolveCustomerIdSync(item);
        if (cId) orderCustomerIds.add(cId);
        if (item._id && mongoose.Types.ObjectId.isValid(item._id)) orderIdsToFetch.add(String(item._id));
    }
    for (const item of cpInput) {
        const cId = resolveCustomerIdSync(item);
        if (cId) orderCustomerIds.add(cId);
    }

    const orderOr = [];
    if (orderIdsToFetch.size) orderOr.push({ _id: { $in: [...orderIdsToFetch] } });
    if (orderCustomerIds.size) orderOr.push({ customerId: { $in: [...orderCustomerIds] } });

    const existingOrders = orderOr.length
        ? await Order.find({ $or: orderOr })
              .select("_id customerId domainUrl orderDate startDate totalPrice")
              .sort({ createdAt: -1 })
              .lean()
        : [];

    const orderById = new Map();
    const orderByDomainPrice = new Map();
    const orderByDateDomain = new Map();

    function indexOrder(o) {
        orderById.set(String(o._id), o._id);
        if (!o.customerId) return;
        const cKey = String(o.customerId);
        const dLower = String(o.domainUrl || "").trim().toLowerCase();
        const oDate = normalizeDate(o.orderDate);
        const tPrice = Number(o.totalPrice) || 0;

        if (dLower) {
            orderByDomainPrice.set(`${cKey}|${dLower}|${tPrice}`, o._id);
            orderMap.set(`${cKey}|${dLower}`, o._id);
        }
        orderByDateDomain.set(`${cKey}|${oDate}|${dLower}`, o._id);

        if (!customerOrdersMap.has(cKey)) customerOrdersMap.set(cKey, []);
        customerOrdersMap.get(cKey).push({
            _id: o._id,
            orderDate: oDate,
            startDate: normalizeDate(o.startDate),
            domainUrl: dLower
        });
    }

    for (const o of existingOrders) indexOrder(o);

    const newOrders = [];
    for (const item of ordersInput) {
        const customerId = resolveCustomerIdSync(item);
        const orderDate = normalizeDate(item.orderDate) || new Date().toISOString().slice(0, 10);
        const domainUrl = String(item.domainUrl || "").trim();
        const dLower = domainUrl.toLowerCase();
        const totalPrice = Number(item.totalPrice) || 0;
        const cKey = customerId ? String(customerId) : "";

        let matchedOrderId =
            (item._id && orderById.get(String(item._id))) ||
            (cKey && dLower && orderByDomainPrice.get(`${cKey}|${dLower}|${totalPrice}`)) ||
            (cKey && orderByDateDomain.get(`${cKey}|${orderDate}|${dLower}`)) ||
            null;

        if (!matchedOrderId) {
            matchedOrderId =
                item._id && mongoose.Types.ObjectId.isValid(item._id)
                    ? new mongoose.Types.ObjectId(item._id)
                    : new mongoose.Types.ObjectId();

            const doc = {
                _id: matchedOrderId,
                customerId: customerId || undefined,
                orderDate,
                domainUrl,
                totalPrice,
                paymentStatus: ["Unpaid", "Partially Paid", "Fully Paid"].includes(item.paymentStatus)
                    ? item.paymentStatus
                    : "Unpaid",
                startDate: normalizeDate(item.startDate),
                endDate: normalizeDate(item.endDate),
                customerDetails: item.customerDetails || null
            };
            newOrders.push(doc);
            indexOrder(doc);
            summary.added.orders++;
        } else {
            summary.skipped.orders++;
        }

        if (item._id) orderMap.set(String(item._id), matchedOrderId);
    }

    await insertInBatches(Order, newOrders);

    // 4. CustomerProducts (1 bulk read + O(1) lookup + batched insertMany & bulkWrite)
    const cpCustomerIds = new Set();
    const cpIdsToFetch = new Set();
    for (const item of cpInput) {
        const cId = resolveCustomerIdSync(item);
        if (cId) cpCustomerIds.add(cId);
        if (item._id && mongoose.Types.ObjectId.isValid(item._id)) cpIdsToFetch.add(String(item._id));
    }

    const cpOr = [];
    if (cpIdsToFetch.size) cpOr.push({ _id: { $in: [...cpIdsToFetch] } });
    if (cpCustomerIds.size) cpOr.push({ customerId: { $in: [...cpCustomerIds] } });

    const existingCPs = cpOr.length ? await CustomerProduct.find({ $or: cpOr }).lean() : [];
    const cpById = new Map();
    const cpByKey = new Map();

    const makeCpKey = (cId, prod, variant, domain, price) =>
        `${String(cId)}|${String(prod || "").trim().toLowerCase()}|${String(variant || "").trim().toLowerCase()}|${String(domain || "").trim().toLowerCase()}|${Number(price) || 0}`;

    for (const cp of existingCPs) {
        cpById.set(String(cp._id), cp);
        cpByKey.set(makeCpKey(cp.customerId, cp.product, cp.variant, cp.domainUrl, cp.price), cp);
    }

    const newCustomerProducts = [];
    const cpBulkOps = [];

    for (const item of cpInput) {
        const customerId = resolveCustomerIdSync(item);

        const rawProduct = String(item.product || "").trim();
        const rawVariant = String(item.variant || "").trim();
        const m = matchProduct(rawProduct, rawVariant);
        const productName = m.product;
        const variant = m.variant || "Standard";
        const domainUrl = String(item.domainUrl || "").trim();

        if (!m.matched && rawProduct) {
            unmatchedProducts.add(rawProduct);
            if (process.env.SKIP_UNMATCHED_PRODUCTS === "true") {
                summary.skipped.customerProducts++;
                continue;
            }
        }
        const price = Number(item.price) || 0;

        if (!customerId) {
            summary.skipped.customerProducts++;
            continue;
        }

        let orderId = null;
        const cKey = String(customerId);
        const dLower = domainUrl.toLowerCase();
        if (item.orderId && orderMap.has(String(item.orderId))) {
            orderId = orderMap.get(String(item.orderId));
        } else if (dLower && orderMap.has(`${cKey}|${dLower}`)) {
            orderId = orderMap.get(`${cKey}|${dLower}`);
        } else if (item.orderId && mongoose.Types.ObjectId.isValid(item.orderId)) {
            orderId = new mongoose.Types.ObjectId(item.orderId);
        } else if (customerOrdersMap.has(cKey)) {
            const custOrders = customerOrdersMap.get(cKey);
            const cpStart = normalizeDate(item.startDate);
            const matchedOrder =
                (dLower && custOrders.find((o) => o.domainUrl === dLower)) ||
                custOrders.find((o) => cpStart && (o.startDate === cpStart || o.orderDate === cpStart)) ||
                custOrders[0];
            orderId = matchedOrder?._id || null;
        }

        if (!orderId) {
            summary.skipped.customerProducts++;
            continue;
        }

        const incomingPayments = normalizePaymentHistory(item.paymentHistory);
        const incomingRenewals = normalizeRenewalHistory(item.renewalHistory);
        const derived = deriveProductFields(item, m.sub, incomingRenewals);

        const cpKey = makeCpKey(customerId, productName, variant, domainUrl, price);
        const existing =
            (item._id && cpById.get(String(item._id))) || (productName && cpByKey.get(cpKey)) || null;

        if (existing) {
            const updated = mergePaymentAndRenewalHistory(
                existing,
                incomingPayments,
                incomingRenewals
            );
            const setFields = {};
            if (updated) {
                setFields.paymentHistory = existing.paymentHistory;
                setFields.renewalHistory = existing.renewalHistory;
            }
            let fixed = false;
            for (const [k, v] of Object.entries(derived)) {
                const cur = existing[k];
                if (cur !== v && !(cur == null && v == null)) {
                    existing[k] = v;
                    setFields[k] = v;
                    fixed = true;
                }
            }
            if (updated || fixed) {
                cpBulkOps.push({
                    updateOne: {
                        filter: { _id: existing._id },
                        update: { $set: setFields }
                    }
                });
                summary.updated.customerProducts++;
            } else {
                summary.skipped.customerProducts++;
            }
            continue;
        }

        const { _id, __v, createdAt, updatedAt, ...rest } = item;
        const newCp = {
            ...rest,
            ...derived,
            _id:
                item._id && mongoose.Types.ObjectId.isValid(item._id)
                    ? new mongoose.Types.ObjectId(item._id)
                    : new mongoose.Types.ObjectId(),
            customerId,
            orderId,
            product: productName,
            domainUrl,
            variant,
            price,
            quantity: Number(item.quantity) || 1,
            startDate: normalizeDate(item.startDate),
            endDate: normalizeDate(item.endDate),
            paymentHistory: incomingPayments,
            renewalHistory: incomingRenewals
        };
        newCustomerProducts.push(newCp);
        cpByKey.set(cpKey, newCp);
        summary.added.customerProducts++;
    }

    await insertInBatches(CustomerProduct, newCustomerProducts);
    await bulkWriteInBatches(CustomerProduct, cpBulkOps);

    // 5. Expenses (1 bulk read + O(1) Set lookup + batched insertMany)
    const expIdsToFetch = new Set();
    const expTitlesToFetch = new Set();
    for (const item of expensesInput) {
        if (!item?.title) continue;
        if (item._id && mongoose.Types.ObjectId.isValid(item._id)) expIdsToFetch.add(String(item._id));
        expTitlesToFetch.add(String(item.title).trim());
    }

    const expOr = [];
    if (expIdsToFetch.size) expOr.push({ _id: { $in: [...expIdsToFetch] } });
    if (expTitlesToFetch.size) {
        expOr.push({ title: { $in: [...expTitlesToFetch].map(exactInsensitive) } });
    }

    const existingExpenses = expOr.length
        ? await Expense.find({ $or: expOr }).select("_id title amount date").lean()
        : [];

    const expIdSet = new Set(existingExpenses.map((e) => String(e._id)));
    const expKeySet = new Set(
        existingExpenses.map(
            (e) =>
                `${String(e.title || "").trim().toLowerCase()}|${Number(e.amount) || 0}|${normalizeDate(e.date)}`
        )
    );

    const newExpenses = [];
    for (const item of expensesInput) {
        if (!item?.title) continue;
        const date = normalizeDate(item.date);
        const amount = Number(item.amount) || 0;
        const key = `${String(item.title).trim().toLowerCase()}|${amount}|${date}`;

        const exists =
            (item._id && expIdSet.has(String(item._id))) || expKeySet.has(key);

        if (!exists) {
            const { _id, __v, createdAt, updatedAt, ...rest } = item;
            newExpenses.push({ ...rest, amount, date: date || rest.date });
            expKeySet.add(key);
            summary.added.expenses++;
        } else {
            summary.skipped.expenses++;
        }
    }

    await insertInBatches(Expense, newExpenses);

    summary.unmatchedProducts = [...unmatchedProducts];
    return summary;
}

async function main() {
    try {
        await connectDB();
        const inputPath = process.argv[2] ? path.resolve(process.argv[2]) : null;
        const data = await loadInputData(inputPath);
        const summary = await appendToDatabase(data);
        console.log("✅ Sync Summary:", JSON.stringify(summary, null, 2));
    } catch (error) {
        console.error("❌ DataAdd Error:", error.message);
    } finally {
        await mongoose.connection.close();
    }
}

/**
 * Fast, read-only bulk check (O(1) per record via Maps/Sets) to annotate
 * temp draft records with whether they already exist in MongoDB.
 */
async function annotateDraftWithDbStatus(data = {}) {
    const customersInput = Array.isArray(data.customers) ? data.customers : [];
    const ordersInput = Array.isArray(data.orders) ? data.orders : [];
    const cpInput = Array.isArray(data.customerProducts) ? data.customerProducts : [];
    const expensesInput = Array.isArray(data.expenses) ? data.expenses : [];

    // 1. Products
    const dbProducts = await Product.find({}).select("name subCategories").lean();
    const dbProductNames = dbProducts.map((p) => p.name).filter(Boolean);
    const matchCache = new Map();
    const checkProduct = (rawProd, rawVar) => {
        const key = `${rawProd}\u0000${rawVar}`;
        if (matchCache.has(key)) return matchCache.get(key);
        const matchedName = findBestMatch(rawProd, dbProductNames);
        const res = { matched: Boolean(matchedName), matchedName: matchedName || rawProd };
        matchCache.set(key, res);
        return res;
    };

    // 2. Customers
    const custIds = new Set();
    const custEmails = new Set();
    const custPhones = new Set();
    const custNames = new Set();
    for (const item of customersInput) {
        if (!item?.name) continue;
        if (item._id && mongoose.Types.ObjectId.isValid(item._id)) custIds.add(String(item._id));
        for (const e of normalizeArray(item.email)) custEmails.add(e.toLowerCase());
        for (const p of normalizeArray(item.phone)) custPhones.add(p);
        custNames.add(item.name.trim());
    }
    for (const item of [...ordersInput, ...cpInput]) {
        if (item?.customerId && mongoose.Types.ObjectId.isValid(item.customerId)) {
            custIds.add(String(item.customerId));
        }
        if (item?.customerName) custNames.add(String(item.customerName).trim());
    }

    const custOr = [];
    if (custIds.size) custOr.push({ _id: { $in: [...custIds] } });
    if (custEmails.size) custOr.push({ email: { $in: [...custEmails] } });
    if (custPhones.size) custOr.push({ phone: { $in: [...custPhones] } });
    if (custNames.size) custOr.push({ name: { $in: [...custNames].map(exactInsensitive) } });

    const existingCustomers = custOr.length
        ? await Customer.find({ $or: custOr }).select("_id name email phone").lean()
        : [];

    const custById = new Map();
    const custByEmail = new Map();
    const custByPhone = new Map();
    const custByName = new Map();
    for (const c of existingCustomers) {
        custById.set(String(c._id), c._id);
        if (c.name) custByName.set(c.name.trim().toLowerCase(), c._id);
        for (const e of c.email || []) custByEmail.set(String(e).toLowerCase(), c._id);
        for (const p of c.phone || []) custByPhone.set(String(p), c._id);
    }

    const customersStatus = customersInput.map((item) => {
        if (!item?.name) return { status: "new" };
        const emails = normalizeArray(item.email).map((e) => e.toLowerCase());
        const phones = normalizeArray(item.phone);
        const matchedId =
            (item._id && custById.get(String(item._id))) ||
            emails.map((e) => custByEmail.get(e)).find(Boolean) ||
            phones.map((p) => custByPhone.get(p)).find(Boolean) ||
            custByName.get(item.name.trim().toLowerCase()) ||
            null;
        return matchedId
            ? { status: "existing", existingId: String(matchedId) }
            : { status: "new" };
    });

    const resolveCustId = (item) =>
        (item?.customerId && custById.get(String(item.customerId))) ||
        (item?.customerName && custByName.get(String(item.customerName).trim().toLowerCase())) ||
        null;

    // 3. Orders
    const allCustIds = new Set(existingCustomers.map((c) => c._id));
    const orderIds = new Set();
    for (const item of ordersInput) {
        if (item?._id && mongoose.Types.ObjectId.isValid(item._id)) orderIds.add(String(item._id));
    }
    const orderOr = [];
    if (orderIds.size) orderOr.push({ _id: { $in: [...orderIds] } });
    if (allCustIds.size) orderOr.push({ customerId: { $in: [...allCustIds] } });

    const existingOrders = orderOr.length
        ? await Order.find({ $or: orderOr })
              .select("_id customerId domainUrl orderDate totalPrice")
              .lean()
        : [];
    const orderById = new Map();
    const orderByDomainPrice = new Map();
    const orderByDateDomain = new Map();
    for (const o of existingOrders) {
        orderById.set(String(o._id), o._id);
        if (!o.customerId) continue;
        const cKey = String(o.customerId);
        const dLower = String(o.domainUrl || "").trim().toLowerCase();
        if (dLower) orderByDomainPrice.set(`${cKey}|${dLower}|${Number(o.totalPrice) || 0}`, o._id);
        orderByDateDomain.set(`${cKey}|${normalizeDate(o.orderDate)}|${dLower}`, o._id);
    }

    const ordersStatus = ordersInput.map((item) => {
        const cId = resolveCustId(item);
        const cKey = cId ? String(cId) : "";
        const dLower = String(item?.domainUrl || "").trim().toLowerCase();
        const oDate = normalizeDate(item?.orderDate);
        const tPrice = Number(item?.totalPrice) || 0;

        const matchedId =
            (item?._id && orderById.get(String(item._id))) ||
            (cKey && dLower && orderByDomainPrice.get(`${cKey}|${dLower}|${tPrice}`)) ||
            (cKey && oDate && orderByDateDomain.get(`${cKey}|${oDate}|${dLower}`)) ||
            null;
        return matchedId
            ? { status: "existing", existingId: String(matchedId) }
            : { status: "new" };
    });

    // 4. CustomerProducts
    const cpIds = new Set();
    for (const item of cpInput) {
        if (item?._id && mongoose.Types.ObjectId.isValid(item._id)) cpIds.add(String(item._id));
    }
    const cpOr = [];
    if (cpIds.size) cpOr.push({ _id: { $in: [...cpIds] } });
    if (allCustIds.size) cpOr.push({ customerId: { $in: [...allCustIds] } });

    const existingCPs = cpOr.length
        ? await CustomerProduct.find({ $or: cpOr })
              .select("_id customerId product variant domainUrl price paymentHistory renewalHistory")
              .lean()
        : [];
    const cpById = new Map();
    const cpByKey = new Map();
    const makeCpKey = (cId, prod, variant, domain, price) =>
        `${String(cId)}|${String(prod || "").trim().toLowerCase()}|${String(variant || "").trim().toLowerCase()}|${String(domain || "").trim().toLowerCase()}|${Number(price) || 0}`;

    for (const cp of existingCPs) {
        cpById.set(String(cp._id), cp);
        cpByKey.set(makeCpKey(cp.customerId, cp.product, cp.variant, cp.domainUrl, cp.price), cp);
    }

    const customerProductsStatus = cpInput.map((item) => {
        const cId = resolveCustId(item);
        const rawProd = String(item?.product || "").trim();
        const rawVar = String(item?.variant || "").trim();
        const prodCheck = checkProduct(rawProd, rawVar);
        const variant = rawVar || "Standard";
        const domain = String(item?.domainUrl || "").trim();
        const price = Number(item?.price) || 0;

        let existing = null;
        if (item?._id && cpById.has(String(item._id))) {
            existing = cpById.get(String(item._id));
        } else if (cId && prodCheck.matchedName) {
            existing = cpByKey.get(makeCpKey(cId, prodCheck.matchedName, variant, domain, price)) || null;
        }

        if (!existing) {
            return {
                status: "new",
                customerInDb: Boolean(cId),
                unmatchedProduct: Boolean(rawProd && !prodCheck.matched),
            };
        }

        const hasIncoming =
            (Array.isArray(item?.paymentHistory) && item.paymentHistory.length > 0) ||
            (Array.isArray(item?.renewalHistory) && item.renewalHistory.length > 0);
        return {
            status: hasIncoming ? "will_update" : "existing",
            existingId: String(existing._id),
            customerInDb: true,
            unmatchedProduct: Boolean(rawProd && !prodCheck.matched),
        };
    });

    // 5. Expenses
    const expIds = new Set();
    const expTitles = new Set();
    for (const item of expensesInput) {
        if (!item?.title) continue;
        if (item._id && mongoose.Types.ObjectId.isValid(item._id)) expIds.add(String(item._id));
        expTitles.add(String(item.title).trim());
    }
    const expOr = [];
    if (expIds.size) expOr.push({ _id: { $in: [...expIds] } });
    if (expTitles.size) expOr.push({ title: { $in: [...expTitles].map(exactInsensitive) } });

    const existingExpenses = expOr.length
        ? await Expense.find({ $or: expOr }).select("_id title amount date").lean()
        : [];
    const expIdSet = new Set(existingExpenses.map((e) => String(e._id)));
    const expKeySet = new Set(
        existingExpenses.map(
            (e) =>
                `${String(e.title || "").trim().toLowerCase()}|${Number(e.amount) || 0}|${normalizeDate(e.date)}`
        )
    );

    const expensesStatus = expensesInput.map((item) => {
        if (!item?.title) return { status: "new" };
        const key = `${String(item.title).trim().toLowerCase()}|${Number(item.amount) || 0}|${normalizeDate(item.date)}`;
        const exists = (item._id && expIdSet.has(String(item._id))) || expKeySet.has(key);
        return { status: exists ? "existing" : "new" };
    });

    return {
        customers: customersStatus,
        orders: ordersStatus,
        customerProducts: customerProductsStatus,
        expenses: expensesStatus,
    };
}

if (require.main === module) {
    main();
}

module.exports = { appendToDatabase, annotateDraftWithDbStatus, normalizeDate, normalizeArray };