"use strict";

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const multer = require("multer");
const admin = require("firebase-admin");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";

app.disable("x-powered-by");
app.set("trust proxy", 1);

/* ============================================================
   FIREBASE INIT
============================================================ */
const serviceAccountPath = path.join(
  __dirname,
  "firebase-service-account.json",
);
if (fs.existsSync(serviceAccountPath)) {
  admin.initializeApp({
    credential: admin.credential.cert(require(serviceAccountPath)),
  });
  console.log("🔥 Firebase initialized from service account file");
} else if (
  process.env.FIREBASE_PROJECT_ID &&
  process.env.FIREBASE_CLIENT_EMAIL &&
  process.env.FIREBASE_PRIVATE_KEY
) {
  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, "\n"),
    }),
  });
  console.log("🔥 Firebase initialized from .env");
} else {
  console.error("❌ No Firebase credentials found");
  console.error(
    "   Provide firebase-service-account.json or FIREBASE_* in .env",
  );
  process.exit(1);
}

const db = admin.firestore();
const examsCol = db.collection("exams");
const materialsCol = db.collection("materials");
const leadsCol = db.collection("leads");
const couponsCol = db.collection("coupons");
const ordersCol = db.collection("orders");
const tokensCol = db.collection("tokens");
const settingsCol = db.collection("settings");
const customersCol = db.collection("customers");

/* ============================================================
   RAZORPAY
============================================================ */
let razorpay = null;
let PAYMENTS_ENABLED = false;
try {
  if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
    const Razorpay = require("razorpay");
    razorpay = new Razorpay({
      key_id: process.env.RAZORPAY_KEY_ID,
      key_secret: process.env.RAZORPAY_KEY_SECRET,
    });
    PAYMENTS_ENABLED = true;
    console.log("💳 Razorpay enabled");
  }
} catch (e) {
  console.log("ℹ Razorpay not configured — add keys to .env");
}

/* ============================================================
   PASS / SUBSCRIPTION HELPERS
============================================================ */
function defaultPassesConfig() {
  return {
    enabled: true,
    title: "All-Exam Pass",
    subtitle: "One payment. Every exam, every new drop.",
    plans: [
      {
        id: "monthly",
        name: "Monthly",
        price: 199,
        mrp: 399,
        interval: "month",
        durationDays: 30,
        enabled: true,
        highlight: false,
        order: 1,
        badge: "",
        ctaLabel: "Start monthly",
        examIds: [],
        benefits: [
          "Every paid pack, every exam",
          "All new material while active",
          "Cancel anytime — no auto-renew",
        ],
        externalUrl: "",
      },
      {
        id: "yearly",
        name: "Yearly",
        price: 1499,
        mrp: 2499,
        interval: "year",
        durationDays: 365,
        enabled: true,
        highlight: true,
        order: 2,
        badge: "Best value",
        ctaLabel: "Start yearly",
        examIds: [],
        benefits: [
          "Everything in Monthly",
          "2 months free vs monthly",
          "Priority on new drops",
        ],
        externalUrl: "",
      },
    ],
  };
}

/**
 * Resolve the effective pass config. Prefers `settings.passes`; falls back
 * to a single plan derived from the legacy `settings.bundle`.
 */
async function getPassConfig() {
  const s = (await getSettings()) || {};

  if (s.passes && Array.isArray(s.passes.plans) && s.passes.plans.length > 0) {
    return {
      enabled: s.passes.enabled !== false,
      title: s.passes.title || "All-Exam Pass",
      subtitle: s.passes.subtitle || "",
      plans: s.passes.plans,
    };
  }

  const b = s.bundle || {};
  if (b && b.enabled !== false && Number(b.price) > 0) {
    return {
      enabled: true,
      title: b.title || "All-Exam Pass",
      subtitle: b.subtitle || "",
      plans: [
        {
          id: "annual",
          name: "Annual",
          price: Number(b.price) || 999,
          mrp: Number(b.mrp) || 0,
          interval: "year",
          durationDays: 365,
          enabled: true,
          highlight: true,
          order: 1,
          badge: "",
          ctaLabel: b.buttonLabel || "Get the pass",
          examIds: [],
          benefits: String(b.points || "")
            .split("\n")
            .map((x) => x.trim())
            .filter(Boolean),
          externalUrl: b.url || "",
        },
      ],
    };
  }

  return { enabled: false, title: "", subtitle: "", plans: [] };
}

async function getEnabledPlan(planId) {
  const cfg = await getPassConfig();
  if (!cfg.enabled) return null;
  return (
    cfg.plans.find(
      (p) => p && p.id === planId && p.enabled !== false && Number(p.price) > 0,
    ) || null
  );
}

/**
 * Read the current pass state from an already-loaded customer document.
 * Pass lives on the customer doc:
 *   customers/{id}.pass = { planId, status, startedAt, expiresAt, lastOrderId }
 */
async function getCustomerPassFromDoc(c) {
  if (!c || !c.pass) return { active: false };
  const p = c.pass;
  if (p.status !== "active") return { active: false };
  const expiresAt = new Date(p.expiresAt).getTime();
  if (!(expiresAt > Date.now())) return { active: false };
  const cfg = await getPassConfig();
  const plan = (cfg.plans || []).find((x) => x && x.id === p.planId);
  return {
    active: true,
    planId: p.planId,
    planName: plan ? plan.name : p.planId,
    startedAt: p.startedAt || null,
    expiresAt: p.expiresAt,
    examIds: (plan && plan.examIds) || [],
  };
}

async function getCustomerPass(customerId) {
  const doc = await customersCol.doc(customerId).get();
  if (!doc.exists) return { active: false };
  return getCustomerPassFromDoc({ id: doc.id, ...doc.data() });
}

/**
 * The download gate — called for BOTH free and paid material.
 *   - not logged in       → 401
 *   - draft / unpublished → 404
 *   - free material       → 200 (login is enough)
 *   - active pass covers  → 200
 *   - prior paid purchase → 200
 *   - otherwise           → 402
 */
async function canDownload(customer, material) {
  if (!customer) return { ok: false, code: 401, error: "Log in to download" };
  if (!material) return { ok: false, code: 404, error: "Not found" };
  if (material.status === "draft")
    return { ok: false, code: 404, error: "Not found" };

  const now = Date.now();
  if (material.publishAt && new Date(material.publishAt).getTime() > now)
    return { ok: false, code: 404, error: "Not found" };
  if (material.expiresAt && new Date(material.expiresAt).getTime() < now)
    return { ok: false, code: 404, error: "Not found" };

  // Free — login is the only requirement
  if (!(material.price > 0)) return { ok: true, via: "free" };

  // Pass?
  const pass = await getCustomerPassFromDoc(customer);
  if (pass.active) {
    const scope = pass.examIds || [];
    if (scope.length === 0 || scope.indexOf(material.exam) !== -1)
      return { ok: true, via: "pass", pass };
  }

  // Individual purchase?
  const byId = await ordersCol.where("customerId", "==", customer.id).get();
  const paidById = byId.docs.some((d) => {
    const o = d.data();
    return o.materialId === material.id && o.status === "paid";
  });
  if (paidById) return { ok: true, via: "purchase" };

  // Legacy purchase by email?
  const email = String(customer.email || "").toLowerCase();
  if (email) {
    const byEmail = await ordersCol.where("customer.email", "==", email).get();
    const paidByEmail = byEmail.docs.some((d) => {
      const o = d.data();
      return o.materialId === material.id && o.status === "paid";
    });
    if (paidByEmail) return { ok: true, via: "purchase" };
  }

  return {
    ok: false,
    code: 402,
    error: "Buy this pack or get a pass to download",
  };
}

/**
 * Idempotent fulfilment for a pass order.
 * Runs inside a Firestore transaction so webhook + client confirm can't
 * double-extend a subscription.
 */
async function fulfilPass(orderId, paymentId) {
  const orderRef = ordersCol.doc(orderId);
  return db.runTransaction(async (tx) => {
    const orderDoc = await tx.get(orderRef);
    if (!orderDoc.exists) return { ok: false, error: "Order not found" };
    const order = orderDoc.data();
    if (order.kind !== "pass") return { ok: false, error: "Not a pass order" };
    if (order.status === "paid") {
      return { ok: true, already: true, order };
    }
    if (!order.customerId)
      return { ok: false, error: "Order has no customerId" };

    const customerRef = customersCol.doc(order.customerId);
    const customerDoc = await tx.get(customerRef);
    if (!customerDoc.exists) return { ok: false, error: "Customer not found" };

    const c = customerDoc.data();
    const now = new Date();
    const current = c.pass;
    const isActive =
      current &&
      current.status === "active" &&
      new Date(current.expiresAt) > now;
    const base = isActive ? new Date(current.expiresAt) : now;
    const days = Number(order.durationDays) || 30;
    const newExpiry = new Date(base.getTime() + days * 864e5);

    tx.update(orderRef, {
      status: "paid",
      paymentId,
      paidAt: now.toISOString(),
    });
    tx.set(
      customerRef,
      {
        pass: {
          planId: order.planId,
          status: "active",
          startedAt: isActive ? current.startedAt : now.toISOString(),
          expiresAt: newExpiry.toISOString(),
          lastOrderId: orderId,
        },
      },
      { merge: true },
    );

    return { ok: true, order, newExpiry };
  });
}

function validatePassesConfig(p) {
  if (!p || typeof p !== "object")
    return { ok: false, error: "passes must be an object" };
  const plans = Array.isArray(p.plans) ? p.plans : [];
  const seen = new Set();
  for (const plan of plans) {
    const id = String((plan && plan.id) || "").trim();
    if (!/^[a-z0-9-]{2,32}$/.test(id))
      return { ok: false, error: `Invalid plan id: "${id}"` };
    if (seen.has(id)) return { ok: false, error: `Duplicate plan id: "${id}"` };
    seen.add(id);
    if (!(Number(plan.price) >= 0))
      return { ok: false, error: `Plan ${id}: price must be a number` };
    const d = Number(plan.durationDays);
    if (!(d >= 1 && d <= 36500))
      return {
        ok: false,
        error: `Plan ${id}: durationDays must be 1–36500`,
      };
  }
  if (p.enabled !== false && plans.length === 0)
    return {
      ok: false,
      error: "At least one plan is required when passes are enabled",
    };
  return { ok: true };
}

/* ============================================================
   RAZORPAY WEBHOOK HANDLER
============================================================ */
async function handleRazorpayWebhook(req, res) {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      console.warn("Razorpay webhook secret not configured");
      return res.status(503).json({ error: "Webhook not configured" });
    }
    const signature = req.headers["x-razorpay-signature"];
    if (!signature) return res.status(400).json({ error: "Missing signature" });

    const body = req.body;
    if (!body || !Buffer.isBuffer(body))
      return res.status(400).json({ error: "Invalid body" });

    const expected = crypto
      .createHmac("sha256", secret)
      .update(body)
      .digest("hex");
    const a = Buffer.from(expected, "hex");
    const b = Buffer.from(String(signature), "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
      return res.status(400).json({ error: "Invalid signature" });

    let event;
    try {
      event = JSON.parse(body.toString("utf8"));
    } catch (e) {
      return res.status(400).json({ error: "Invalid JSON" });
    }

    if (event.event === "payment.captured") {
      const payment =
        event.payload && event.payload.payment && event.payload.payment.entity;
      if (payment && payment.order_id) {
        const orderDoc = await ordersCol.doc(payment.order_id).get();
        if (orderDoc.exists) {
          const order = orderDoc.data();
          if (order.kind === "pass") {
            await fulfilPass(payment.order_id, payment.id);
          } else if (order.status !== "paid") {
            await ordersCol.doc(payment.order_id).update({
              status: "paid",
              paymentId: payment.id,
              paidAt: new Date().toISOString(),
            });
          }
        }
      }
    }

    res.json({ ok: true });
  } catch (e) {
    console.error("webhook error:", e);
    res.status(500).json({ error: "Webhook failed" });
  }
}

/* ============================================================
   MIDDLEWARE
   The webhook route MUST be registered before express.json()
   so it receives the raw body for signature verification.
============================================================ */
app.use(cors());

app.post(
  "/api/webhooks/razorpay",
  express.raw({ type: "*/*" }),
  handleRazorpayWebhook,
);

app.use(express.json({ limit: "10mb" }));

const rateBuckets = new Map();
function rateLimit(windowMs, max, keyFn) {
  return (req, res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    let b = rateBuckets.get(key);
    if (!b || now - b.start > windowMs) {
      b = { start: now, count: 0 };
      rateBuckets.set(key, b);
    }
    b.count++;
    if (b.count > max)
      return res
        .status(429)
        .json({ error: "Too many requests. Try again later." });
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets)
    if (now - v.start > 300000) rateBuckets.delete(k);
}, 60000);

/* ============================================================
   HELPERS
============================================================ */
function uid() {
  return Math.random().toString(36).slice(2, 10);
}
function slugify(s) {
  return (
    String(s || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || uid()
  );
}
const escHtml = (s) =>
  String(s == null ? "" : s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );
const fmtINR = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");

async function getSettings() {
  const doc = await settingsCol.doc("site").get();
  return doc.exists ? doc.data() : null;
}
async function saveSettings(patch) {
  const current = (await getSettings()) || {};
  const merged = { ...current, ...patch };
  await settingsCol.doc("site").set(merged);
  return merged;
}

/**
 * Trim public material payloads so file URLs never leak.
 * Admin endpoints still return the full doc.
 */
function publicMaterial(doc) {
  const m = { id: doc.id, ...doc.data() };
  delete m.privateFileUrl;
  delete m.fileUrl;
  delete m.buyUrl;
  return m;
}

/* ============================================================
   PASSWORD HASHING
============================================================ */
function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(plain), salt, 32).toString("hex");
  return "scrypt$" + salt + "$" + hash;
}
function verifyPassword(plain, stored) {
  if (!stored || typeof stored !== "string") return false;
  if (stored.indexOf("scrypt$") === 0) {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    let actual;
    try {
      actual = crypto.scryptSync(String(plain), parts[1], 32).toString("hex");
    } catch (e) {
      return false;
    }
    const a = Buffer.from(actual, "hex");
    const b = Buffer.from(parts[2], "hex");
    if (a.length !== b.length) return false;
    try {
      return crypto.timingSafeEqual(a, b);
    } catch (e) {
      return false;
    }
  }
  return String(plain) === stored;
}
function looksHashed(v) {
  return typeof v === "string" && v.indexOf("scrypt$") === 0;
}

/* ============================================================
   SEED
============================================================ */
async function ensureSeed() {
  const snapshot = await examsCol.limit(1).get();
  if (!snapshot.empty) {
    console.log("ℹ Database already seeded");
    return;
  }
  console.log("📦 Seeding initial data...");
  const now = Date.now(),
    day = 864e5;
  const stamp = (n) => new Date(now - n * day).toISOString();
  const G = "Government exams",
    C = "Career & skills";

  const exams = [
    {
      id: "ssc",
      name: "SSC",
      short: "SSC",
      hue: 222,
      group: G,
      status: "live",
      blurb: "CGL, CHSL, MTS and more",
      order: 1,
    },
    {
      id: "banking",
      name: "Banking",
      short: "BK",
      hue: 158,
      group: G,
      status: "live",
      blurb: "IBPS, SBI and RBI exams",
      order: 2,
    },
    {
      id: "railway",
      name: "Railway",
      short: "RRB",
      hue: 24,
      group: G,
      status: "live",
      blurb: "NTPC, Group D and ALP",
      order: 3,
    },
    {
      id: "upsc",
      name: "UPSC",
      short: "UP",
      hue: 272,
      group: G,
      status: "live",
      blurb: "Prelims, Mains and strategy",
      order: 4,
    },
    {
      id: "defence",
      name: "Defence",
      short: "DEF",
      hue: 96,
      group: G,
      status: "live",
      blurb: "NDA, CDS and Agniveer",
      order: 5,
    },
    {
      id: "teaching",
      name: "Teaching",
      short: "TCH",
      hue: 336,
      group: G,
      status: "live",
      blurb: "CTET, KVS and state TET",
      order: 6,
    },
    {
      id: "police",
      name: "Police",
      short: "POL",
      hue: 200,
      group: G,
      status: "live",
      blurb: "Constable and SI exams",
      order: 7,
    },
    {
      id: "statepsc",
      name: "State PSC",
      short: "PSC",
      hue: 44,
      group: G,
      status: "live",
      blurb: "State civil services",
      order: 8,
    },
    {
      id: "data-analyst",
      name: "Data Analyst",
      short: "DA",
      hue: 190,
      group: C,
      status: "live",
      blurb: "Excel, SQL, Power BI and Python",
      order: 9,
    },
    {
      id: "software",
      name: "Software Developer",
      short: "DEV",
      hue: 250,
      group: C,
      status: "soon",
      blurb: "DSA, web basics and interviews",
      order: 10,
    },
    {
      id: "digital-marketing",
      name: "Digital Marketing",
      short: "DM",
      hue: 320,
      group: C,
      status: "soon",
      blurb: "SEO, ads and analytics",
      order: 11,
    },
    {
      id: "accounts",
      name: "Accounts & Finance",
      short: "FIN",
      hue: 150,
      group: C,
      status: "soon",
      blurb: "Tally, GST and accounting",
      order: 12,
    },
    {
      id: "data-science",
      name: "Data Science",
      short: "DS",
      hue: 280,
      group: C,
      status: "soon",
      blurb: "Statistics, ML and projects",
      order: 13,
    },
    {
      id: "cloud",
      name: "Cloud & DevOps",
      short: "CLD",
      hue: 205,
      group: C,
      status: "soon",
      blurb: "AWS, Linux and CI/CD",
      order: 14,
    },
  ];
  const examBatch = db.batch();
  exams.forEach((e) => examBatch.set(examsCol.doc(e.id), e));
  await examBatch.commit();

  const mat = (
    id,
    title,
    exam,
    type,
    language,
    pages,
    price,
    mrp,
    featured,
    description,
    includes,
    age,
  ) => ({
    id,
    title,
    exam,
    type,
    language,
    pages,
    price,
    mrp,
    featured,
    description,
    includes,
    fileUrl: "",
    buyUrl: "",
    privateFileUrl: "",
    thumbnailUrl: "",
    status: "published",
    publishAt: "",
    expiresAt: "",
    razorpay: false,
    createdAt: stamp(age),
  });

  const materials = [
    mat(
      "ssc-cgl-quant-notes",
      "SSC CGL Quantitative Aptitude: Complete Notes",
      "ssc",
      "Notes PDF",
      "Bilingual",
      240,
      199,
      399,
      true,
      "Every quant topic in the CGL syllabus with worked examples, shortcut methods and a practice set at the end of each chapter.",
      "Chapter-wise theory and formulas\nShortcut methods for speed\n1,200+ practice questions with answers",
      3,
    ),
    mat(
      "ssc-cgl-pyq",
      "SSC CGL Previous Year Papers with Solutions",
      "ssc",
      "Previous Year Papers",
      "English",
      620,
      149,
      299,
      true,
      "Solved papers from recent exam cycles, arranged by subject so you can practise one section at a time.",
      "Full solutions for every question\nSubject-wise and year-wise index\nDifficulty and trend notes",
      9,
    ),
    mat(
      "ibps-po-ebook",
      "IBPS PO Prelims + Mains Master E-book",
      "banking",
      "E-book",
      "English",
      480,
      299,
      599,
      true,
      "One book covering reasoning, quant, English and banking awareness for both stages of the PO exam.",
      "Prelims and Mains in one book\nBanking awareness capsule\nSectional practice sets",
      5,
    ),
    mat(
      "banking-reasoning-free",
      "Banking Reasoning Shortcuts (Free)",
      "banking",
      "Notes PDF",
      "English",
      60,
      0,
      0,
      false,
      "A short free pack covering seating arrangement, puzzles and syllogism tricks.",
      "Seating arrangement patterns\nPuzzle solving steps\nSyllogism Venn method",
      12,
    ),
    mat(
      "rrb-ntpc-gs",
      "RRB NTPC General Awareness Notes",
      "railway",
      "Notes PDF",
      "Hindi",
      180,
      129,
      249,
      true,
      "History, geography, polity, science and current affairs written in short, revision-friendly points.",
      "Topic-wise short notes\nStatic GK tables\nLast-year question pattern",
      7,
    ),
    mat(
      "upsc-polity",
      "UPSC Prelims: Indian Polity Notes",
      "upsc",
      "Notes PDF",
      "English",
      310,
      249,
      499,
      true,
      "The whole polity syllabus in structured notes, with article numbers, amendments and quick-revision tables.",
      "Article and amendment tables\nMap of constitutional bodies\nPrelims-style MCQs per chapter",
      4,
    ),
    mat(
      "data-analyst-sql",
      "SQL for Data Analysts: Notes with 150 Practice Queries",
      "data-analyst",
      "Notes PDF",
      "English",
      170,
      199,
      399,
      true,
      "SELECT, joins, grouping and window functions explained step by step with business examples.",
      "Query patterns explained\n150 practice queries with answers\nInterview question bank",
      2,
    ),
    mat(
      "excel-analytics-free",
      "Excel for Analytics: Starter Guide (Free)",
      "data-analyst",
      "Notes PDF",
      "English",
      50,
      0,
      0,
      false,
      "Pivot tables, lookups and charts explained with simple datasets.",
      "Pivot tables in 30 minutes\nXLOOKUP and IF patterns\nClean-data checklist",
      1,
    ),
  ];
  const matBatch = db.batch();
  materials.forEach((m) => matBatch.set(materialsCol.doc(m.id), m));
  await matBatch.commit();

  await couponsCol.doc("welcome10").set({
    id: "welcome10",
    code: "WELCOME10",
    type: "percent",
    value: 10,
    maxDiscount: 200,
    minOrder: 99,
    uses: 0,
    maxUses: 1000,
    expiresAt: "",
    active: true,
    createdAt: stamp(0),
  });

  const emptyAdSlot = () => ({
    kind: "adsense",
    slotId: "",
    image: "",
    link: "",
    width: "",
    height: "",
    alt: "",
  });

  const settings = {
    siteName: "PrepShelf",
    tagline: "Study material for government exams and career prep.",
    whatsapp: "",
    telegram: "",
    email: "",
    adminPassword: hashPassword(ADMIN_PASSWORD),
    adminUsers: [],
    parent: { name: "TEMPRIFY", url: "" },
    // New flexible pass config (preferred by the frontend)
    passes: defaultPassesConfig(),
    // Legacy single-plan config kept for backwards compatibility
    bundle: {
      enabled: true,
      title: "All-Exam Pass",
      subtitle: "every exam, one payment",
      price: 999,
      mrp: 2499,
      url: "",
      points:
        "Every e-book and notes PDF on the site\nNew material added at no extra cost\nPriority help on WhatsApp",
      buttonLabel: "Get the pass",
    },
    ads: {
      enabled: false,
      clientId: "",
      placeholders: false,
      slots: {
        "home-mid": emptyAdSlot(),
        "list-top": emptyAdSlot(),
        "detail-side": emptyAdSlot(),
        "detail-bottom": emptyAdSlot(),
      },
    },
    razorpay: { enabled: false, keyId: "" },
    google: { clientId: "", allowedEmails: "" },
    home: {
      tracksTitle: "Choose your path",
      tracksText: "Pick an exam or career track to open its study material.",
      featuredTitle: "Popular study material",
      featuredText: "Chosen by students preparing right now.",
      leadTitle: "Hear first when new material goes live",
      leadText: "Leave your email or WhatsApp number.",
      faqTitle: "Questions students ask",
      faq: [
        {
          q: "Is the study material free?",
          a: "Some packs are free and others are paid. Each pack page shows the price before you decide.",
        },
        {
          q: "What format are the notes in?",
          a: "PDF. They open on any phone, tablet or computer.",
        },
        {
          q: "Which exams do you cover?",
          a: "Government exams such as SSC, Banking, Railway and UPSC, plus career tracks like Data Analyst.",
        },
        {
          q: "Do I need an account?",
          a: "Yes — create a free account to download any pack, including the free ones. It keeps your library in one place.",
        },
        {
          q: "What is the All-Exam Pass?",
          a: "A monthly or yearly pass that unlocks every paid pack on the site while it is active, including new drops.",
        },
      ],
      show: {
        tracks: true,
        featured: true,
        passes: true,
        bundle: true,
        vision: true,
        lead: true,
        faq: true,
      },
    },
    materialsPage: {
      title: "Study material",
      text: "E-books, notes, previous year papers and mock tests. Filter by exam, type or price.",
    },
  };
  await settingsCol.doc("site").set(settings);
  console.log("✅ Seed complete");
}

/* ============================================================
   ADMIN AUTH
============================================================ */
const TOKENS = new Map();
const TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 7;
function issueToken() {
  const token = crypto.randomBytes(32).toString("hex");
  TOKENS.set(token, Date.now() + TOKEN_TTL_MS);
  return token;
}
function auth(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.replace(/^Bearer\s+/i, "");
  if (t && TOKENS.has(t)) {
    const exp = TOKENS.get(t);
    if (exp > Date.now()) return next();
    TOKENS.delete(t);
  }
  res.status(401).json({ error: "unauthorized" });
}
setInterval(
  () => {
    const now = Date.now();
    for (const [t, exp] of TOKENS) if (exp <= now) TOKENS.delete(t);
  },
  1000 * 60 * 60,
);

/* ============================================================
   CUSTOMER AUTH
============================================================ */
const CUSTOMER_TOKENS = new Map();
const CUSTOMER_TTL_MS = 1000 * 60 * 60 * 24 * 30;

function issueCustomerToken(userId) {
  const token = crypto.randomBytes(32).toString("hex");
  CUSTOMER_TOKENS.set(token, {
    userId,
    expiresAt: Date.now() + CUSTOMER_TTL_MS,
  });
  return token;
}
function customerAuth(req, res, next) {
  const h = req.headers.authorization || "";
  const t = h.replace(/^Bearer\s+/i, "");
  if (t && CUSTOMER_TOKENS.has(t)) {
    const rec = CUSTOMER_TOKENS.get(t);
    if (rec.expiresAt > Date.now()) {
      req.customer = rec;
      req.customerToken = t;
      return next();
    }
    CUSTOMER_TOKENS.delete(t);
  }
  res.status(401).json({ error: "unauthorized" });
}

/**
 * Accepts the customer token from EITHER:
 *  - Authorization: Bearer <token>   (fetch / XHR)
 *  - ?token=<token>                  (plain <a href> / new-tab links)
 */
function customerAuthFlexible(req, res, next) {
  const h = req.headers.authorization || "";
  let t = h.replace(/^Bearer\s+/i, "");
  if (!t && req.query && req.query.token) t = String(req.query.token);
  if (t && CUSTOMER_TOKENS.has(t)) {
    const rec = CUSTOMER_TOKENS.get(t);
    if (rec.expiresAt > Date.now()) {
      req.customer = rec;
      req.customerToken = t;
      return next();
    }
    CUSTOMER_TOKENS.delete(t);
  }
  res.status(401).json({ error: "unauthorized" });
}

function optionalCustomer(req, _res, next) {
  const h = req.headers.authorization || "";
  const t = h.replace(/^Bearer\s+/i, "");
  if (t && CUSTOMER_TOKENS.has(t)) {
    const rec = CUSTOMER_TOKENS.get(t);
    if (rec.expiresAt > Date.now()) {
      req.customer = rec;
      req.customerToken = t;
    }
  }
  next();
}
setInterval(
  () => {
    const now = Date.now();
    for (const [t, rec] of CUSTOMER_TOKENS)
      if (rec.expiresAt <= now) CUSTOMER_TOKENS.delete(t);
  },
  1000 * 60 * 60,
);

/**
 * Serialise a customer for the client. `pass` is included so the frontend
 * can show pass state, coverage and expiry without extra round-trips.
 */
function publicCustomer(c, pass) {
  if (!c) return null;
  return {
    id: c.id,
    name: c.name || "",
    email: c.email || "",
    createdAt: c.createdAt || "",
    pass: pass || { active: false },
  };
}
async function findCustomerByEmail(email) {
  const snap = await customersCol.where("email", "==", email).limit(1).get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ...doc.data() };
}
async function findCustomerByGoogleId(gid) {
  if (!gid) return null;
  const snap = await customersCol.where("googleId", "==", gid).limit(1).get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ...doc.data() };
}

/* ============================================================
   ADMIN LOGIN
============================================================ */
app.post(
  "/api/login",
  rateLimit(60000, 10, (r) => r.ip),
  async (req, res) => {
    try {
      const { password } = req.body || {};
      if (!password) return res.status(401).json({ error: "Wrong password" });
      const settings = (await getSettings()) || {};
      const stored = settings.adminPassword || ADMIN_PASSWORD;
      if (!verifyPassword(password, stored))
        return res.status(401).json({ error: "Wrong password" });
      const token = issueToken();
      res.json({ token });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Login failed" });
    }
  },
);

app.post(
  "/api/auth/google",
  rateLimit(60000, 20, (r) => r.ip),
  async (req, res) => {
    try {
      const { credential } = req.body || {};
      if (!credential)
        return res.status(400).json({ error: "Missing Google credential" });
      const fetchFn =
        typeof fetch === "function" ? fetch : require("node-fetch");
      const url =
        "https://oauth2.googleapis.com/tokeninfo?id_token=" +
        encodeURIComponent(credential);
      const gr = await fetchFn(url);
      if (!gr.ok)
        return res.status(401).json({ error: "Invalid Google token" });
      const payload = await gr.json();
      const settings = (await getSettings()) || {};
      const g = settings.google || {};
      if (g.clientId && payload.aud && payload.aud !== g.clientId)
        return res
          .status(401)
          .json({ error: "Token was not issued for this application" });
      const email = String(payload.email || "")
        .trim()
        .toLowerCase();
      if (!email)
        return res.status(401).json({ error: "No email in Google token" });
      const verified =
        payload.email_verified === true || payload.email_verified === "true";
      if (!verified)
        return res.status(401).json({ error: "Google email is not verified" });
      const allowedSetting = String(g.allowedEmails || "")
        .split(/\r?\n/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const allowedEnv = String(process.env.ADMIN_EMAILS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const adminUsers = Array.isArray(settings.adminUsers)
        ? settings.adminUsers
        : [];
      const allowedUsers = adminUsers
        .map((u) => String(u.email || "").toLowerCase())
        .filter(Boolean);
      const allAllowed = []
        .concat(allowedSetting)
        .concat(allowedEnv)
        .concat(allowedUsers);
      if (allAllowed.length && allAllowed.indexOf(email) === -1)
        return res
          .status(403)
          .json({ error: "This Google account is not authorised" });
      const token = issueToken();
      res.json({ token, email, name: payload.name || "" });
    } catch (e) {
      console.error("google auth error:", e);
      res.status(500).json({ error: "Google sign-in failed" });
    }
  },
);

app.post(
  "/api/auth/signup",
  rateLimit(60000, 5, (r) => r.ip),
  async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || "").trim();
      const email = String(body.email || "")
        .trim()
        .toLowerCase();
      const password = String(body.password || "");
      if (name.length < 2)
        return res.status(400).json({ error: "Name is too short" });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return res.status(400).json({ error: "Invalid email address" });
      if (password.length < 6)
        return res
          .status(400)
          .json({ error: "Password must be at least 6 characters" });
      const settings = (await getSettings()) || {};
      const users = Array.isArray(settings.adminUsers)
        ? settings.adminUsers.slice()
        : [];
      if (users.some((u) => String(u.email).toLowerCase() === email))
        return res
          .status(409)
          .json({ error: "An admin with this email already exists" });
      const entry = {
        id: uid(),
        name,
        email,
        password: hashPassword(password),
        createdAt: new Date().toISOString(),
      };
      users.push(entry);
      await saveSettings({ adminUsers: users });
      const token = issueToken();
      res.json({ token, email, name });
    } catch (e) {
      console.error("signup error:", e);
      res.status(500).json({ error: "Sign up failed" });
    }
  },
);

app.post("/api/admin/password", auth, async (req, res) => {
  try {
    const { current, next } = req.body || {};
    if (!current || !next)
      return res.status(400).json({ error: "Missing fields" });
    if (String(next).length < 6)
      return res
        .status(400)
        .json({ error: "New password must be at least 6 characters" });
    const settings = (await getSettings()) || {};
    const stored = settings.adminPassword || ADMIN_PASSWORD;
    if (!verifyPassword(current, stored))
      return res.status(401).json({ error: "Current password is wrong" });
    await saveSettings({ adminPassword: hashPassword(next) });
    res.json({ ok: true });
  } catch (e) {
    console.error("password change error:", e);
    res.status(500).json({ error: "Could not change password" });
  }
});

/* ============================================================
   CUSTOMER AUTH ENDPOINTS
============================================================ */
app.post(
  "/api/customer/signup",
  rateLimit(60000, 10, (r) => r.ip),
  async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || "").trim();
      const email = String(body.email || "")
        .trim()
        .toLowerCase();
      const password = String(body.password || "");
      if (name.length < 2)
        return res.status(400).json({ error: "Name is too short" });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        return res.status(400).json({ error: "Invalid email address" });
      if (password.length < 6)
        return res
          .status(400)
          .json({ error: "Password must be at least 6 characters" });
      const existing = await findCustomerByEmail(email);
      if (existing)
        return res
          .status(409)
          .json({ error: "An account with this email already exists" });
      const id = uid();
      const record = {
        id,
        name,
        email,
        password: hashPassword(password),
        googleId: "",
        picture: "",
        pass: null,
        createdAt: new Date().toISOString(),
        lastLoginAt: new Date().toISOString(),
      };
      await customersCol.doc(id).set(record);
      const token = issueCustomerToken(id);
      res.json({ token, user: publicCustomer(record, { active: false }) });
    } catch (e) {
      console.error("customer signup error:", e);
      res.status(500).json({ error: "Sign up failed" });
    }
  },
);

app.post(
  "/api/customer/login",
  rateLimit(60000, 15, (r) => r.ip),
  async (req, res) => {
    try {
      const body = req.body || {};
      const email = String(body.email || "")
        .trim()
        .toLowerCase();
      const password = String(body.password || "");
      if (!email || !password)
        return res.status(400).json({ error: "Email and password required" });
      const user = await findCustomerByEmail(email);
      if (!user || !user.password)
        return res.status(401).json({ error: "Invalid email or password" });
      if (!verifyPassword(password, user.password))
        return res.status(401).json({ error: "Invalid email or password" });
      await customersCol
        .doc(user.id)
        .set({ lastLoginAt: new Date().toISOString() }, { merge: true });
      const token = issueCustomerToken(user.id);
      const pass = await getCustomerPassFromDoc(user);
      res.json({ token, user: publicCustomer(user, pass) });
    } catch (e) {
      console.error("customer login error:", e);
      res.status(500).json({ error: "Login failed" });
    }
  },
);

app.post(
  "/api/customer/google",
  rateLimit(60000, 20, (r) => r.ip),
  async (req, res) => {
    try {
      const { credential } = req.body || {};
      if (!credential)
        return res.status(400).json({ error: "Missing Google credential" });
      const fetchFn =
        typeof fetch === "function" ? fetch : require("node-fetch");
      const url =
        "https://oauth2.googleapis.com/tokeninfo?id_token=" +
        encodeURIComponent(credential);
      const gr = await fetchFn(url);
      if (!gr.ok)
        return res.status(401).json({ error: "Invalid Google token" });
      const payload = await gr.json();
      const settings = (await getSettings()) || {};
      const g = settings.google || {};
      if (g.clientId && payload.aud && payload.aud !== g.clientId)
        return res
          .status(401)
          .json({ error: "Token was not issued for this application" });
      const email = String(payload.email || "")
        .trim()
        .toLowerCase();
      if (!email)
        return res.status(401).json({ error: "No email in Google token" });
      const verified =
        payload.email_verified === true || payload.email_verified === "true";
      if (!verified)
        return res.status(401).json({ error: "Google email is not verified" });
      const googleId = String(payload.sub || "");
      let user = await findCustomerByGoogleId(googleId);
      if (!user) user = await findCustomerByEmail(email);
      if (!user) {
        const id = uid();
        const record = {
          id,
          name: payload.name || email.split("@")[0],
          email,
          password: "",
          googleId,
          picture: payload.picture || "",
          pass: null,
          createdAt: new Date().toISOString(),
          lastLoginAt: new Date().toISOString(),
        };
        await customersCol.doc(id).set(record);
        user = record;
      } else {
        await customersCol.doc(user.id).set(
          {
            googleId: googleId || user.googleId || "",
            lastLoginAt: new Date().toISOString(),
          },
          { merge: true },
        );
        user = { ...user, googleId: googleId || user.googleId };
      }
      const token = issueCustomerToken(user.id);
      const pass = await getCustomerPassFromDoc(user);
      res.json({ token, user: publicCustomer(user, pass) });
    } catch (e) {
      console.error("customer google error:", e);
      res.status(500).json({ error: "Google sign-in failed" });
    }
  },
);

app.get("/api/customer/me", customerAuth, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const doc = await customersCol.doc(req.customer.userId).get();
    if (!doc.exists) return res.status(401).json({ error: "unauthorized" });
    const c = { id: doc.id, ...doc.data() };
    const pass = await getCustomerPassFromDoc(c);
    res.json({ user: publicCustomer(c, pass) });
  } catch (e) {
    console.error("customer me error:", e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/customer/logout", customerAuth, async (req, res) => {
  if (req.customerToken) CUSTOMER_TOKENS.delete(req.customerToken);
  res.json({ ok: true });
});

/* ============================================================
   CUSTOMER PURCHASES
============================================================ */
async function loadCustomerOrders(userId) {
  const doc = await customersCol.doc(userId).get();
  const email = doc.exists ? String(doc.data().email || "").toLowerCase() : "";
  const [byId, byEmail] = await Promise.all([
    ordersCol.where("customerId", "==", userId).get(),
    email
      ? ordersCol.where("customer.email", "==", email).get()
      : Promise.resolve({ docs: [] }),
  ]);
  const map = new Map();
  [...byId.docs, ...byEmail.docs].forEach((d) =>
    map.set(d.id, { id: d.id, ...d.data() }),
  );
  return [...map.values()].sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
  );
}

app.get("/api/customer/orders", customerAuth, async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const rows = await loadCustomerOrders(req.customer.userId);
    res.json(
      rows
        .filter((o) => o.kind !== "pass")
        .map((o) => ({
          id: o.id,
          orderId: o.orderId || o.id,
          materialId: o.materialId,
          materialTitle: o.materialTitle,
          status: o.status,
          finalAmount: o.finalAmount || 0,
          createdAt: o.createdAt,
          paidAt: o.paidAt || null,
          hasDownload: o.status === "paid" || o.status === "free",
        })),
    );
  } catch (e) {
    console.error("customer orders error:", e);
    res.status(500).json({ error: "DB error" });
  }
});

async function assertOrderOwnership(req, order) {
  const doc = await customersCol.doc(req.customer.userId).get();
  const email = doc.exists ? String(doc.data().email || "").toLowerCase() : "";
  const orderEmail = String(
    (order.customer && order.customer.email) || "",
  ).toLowerCase();
  if (order.customerId === req.customer.userId) return true;
  if (email && orderEmail && email === orderEmail) return true;
  return false;
}

app.get(
  "/api/customer/orders/:id/invoice",
  customerAuthFlexible,
  async (req, res) => {
    try {
      const snap = await ordersCol.doc(req.params.id).get();
      if (!snap.exists)
        return res.status(404).json({ error: "Order not found" });
      const order = { id: snap.id, ...snap.data() };
      if (!(await assertOrderOwnership(req, order)))
        return res.status(403).json({ error: "Not allowed" });
      const settings = (await getSettings()) || {};
      res.set("Content-Type", "text/html; charset=utf-8");
      res.send(buildInvoiceHtml(order, settings));
    } catch (e) {
      console.error("customer invoice error:", e);
      res.status(500).json({ error: "DB error" });
    }
  },
);

/**
 * Legacy per-order download endpoint. Only useful for pre-pass orders.
 * New downloads should go through /api/customer/materials/:id/download.
 */
app.get(
  "/api/customer/orders/:id/download",
  customerAuthFlexible,
  async (req, res) => {
    try {
      const snap = await ordersCol.doc(req.params.id).get();
      if (!snap.exists)
        return res.status(404).json({ error: "Order not found" });
      const order = { id: snap.id, ...snap.data() };
      if (!(await assertOrderOwnership(req, order)))
        return res.status(403).json({ error: "Not allowed" });
      if (order.status !== "paid" && order.status !== "free")
        return res.status(402).json({ error: "Payment not complete" });
      const token = crypto.randomBytes(24).toString("hex");
      const expiresAt = Date.now() + 60 * 60 * 1000;
      await tokensCol.doc(token).set({
        token,
        orderId: req.params.id,
        materialId: order.materialId,
        customerId: req.customer.userId,
        free: order.status === "free",
        createdAt: Date.now(),
        expiresAt,
        downloads: 0,
      });
      res.redirect("/api/download/" + token);
    } catch (e) {
      console.error("customer download error:", e);
      res.status(500).send("Download failed");
    }
  },
);

/* ============================================================
   INVOICE BUILDER
============================================================ */
function buildInvoiceHtml(order, settings) {
  const c = order.customer || {};
  const total = Number(order.finalAmount) || 0;
  const isFree = order.status === "free" || total <= 0;
  const orig = Number(order.originalPrice) || 0;
  const disc = Number(order.discount) || 0;
  const siteName = (settings && settings.siteName) || "PrepShelf";
  const dateVal = order.paidAt || order.createdAt || "";
  const dateStr = dateVal
    ? new Date(dateVal).toLocaleString("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
  const statusLabel = isFree
    ? "Free download"
    : order.status === "paid"
      ? "Paid"
      : order.status === "failed"
        ? "Failed"
        : "Pending";
  const title =
    order.kind === "pass"
      ? `${order.planName || "All-Exam"} pass${order.durationDays ? ` (${order.durationDays} days)` : ""}`
      : order.materialTitle || order.materialId || "Study material";
  return `<!doctype html><html><head><meta charset="utf-8"><title>Invoice ${escHtml(order.orderId || order.id)}</title>
<style>body{font:14px/1.55 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:32px;color:#16233b;background:#fff;margin:0}
.inv{max-width:720px;margin:0 auto;border:1px solid #e4e8ee;border-radius:12px;padding:26px}
.head{display:flex;justify-content:space-between;border-bottom:1px solid #e4e8ee;padding-bottom:16px;margin-bottom:18px;flex-wrap:wrap;gap:18px}
.head h2{margin:0 0 4px;font-size:18px}
.meta{text-align:right;font-size:12px;color:#5a667a;line-height:1.7}
.meta b{color:#16233b}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-bottom:20px}
.grid h4{font-size:10px;text-transform:uppercase;letter-spacing:.1em;color:#5a667a;margin:0 0 6px}
table{width:100%;border-collapse:collapse;margin-bottom:14px}
th,td{padding:10px;border-bottom:1px solid #e4e8ee;text-align:left;font-size:13px}
th{background:#f6f7f9;font-size:10px;text-transform:uppercase;color:#5a667a}
th:last-child,td:last-child{text-align:right}
.sum{margin-left:auto;width:280px}
.sum div{display:flex;justify-content:space-between;padding:7px 0}
.sum .total{border-top:2px solid #16233b;padding-top:10px;margin-top:6px;font-weight:700;font-size:15px}
.foot{margin-top:22px;border-top:1px solid #e4e8ee;padding-top:14px;font-size:11px;color:#5a667a;text-align:center}
@media print{body{padding:0}.inv{border:0}}
</style></head><body><div class="inv">
<div class="head">
  <div><h2>${escHtml(siteName)}</h2>${settings && settings.email ? `<div style="font-size:12px;color:#5a667a">${escHtml(settings.email)}</div>` : ""}
    ${settings && settings.whatsapp ? `<div style="font-size:12px;color:#5a667a">WhatsApp: ${escHtml(settings.whatsapp)}</div>` : ""}</div>
  <div class="meta">Invoice: <b>${escHtml(order.orderId || order.id)}</b><br>Date: <b>${escHtml(dateStr)}</b><br>Status: <b>${escHtml(statusLabel)}</b></div>
</div>
<div class="grid">
  <div><h4>Billed to</h4><b>${escHtml(c.name || "—")}</b><div>${escHtml(c.email || "")}</div><div>${escHtml(c.phone || "")}</div></div>
  <div><h4>Payment</h4>Method: <b>${isFree ? "No payment required" : "Razorpay"}</b>
    ${order.paymentId ? `<div>Payment ID: <b>${escHtml(order.paymentId)}</b></div>` : ""}
    ${order.couponCode ? `<div>Coupon: <b>${escHtml(order.couponCode)}</b></div>` : ""}</div>
</div>
<table><thead><tr><th>Description</th><th>Qty</th><th>Amount</th></tr></thead>
<tbody><tr><td>${escHtml(title)}</td><td>1</td><td>${isFree ? "Free" : fmtINR(orig || total)}</td></tr></tbody></table>
<div class="sum">
  <div><span>Subtotal</span><span>${isFree ? "Free" : fmtINR(orig || total)}</span></div>
  ${disc > 0 ? `<div><span>Discount</span><span>− ${fmtINR(disc)}</span></div>` : ""}
  <div class="total"><span>Total</span><span>${isFree ? "Free" : fmtINR(total)}</span></div>
</div>
<div class="foot">Thank you for your purchase. This is a computer-generated invoice and needs no signature.<br>
${escHtml(siteName)}${settings && settings.tagline ? " — " + escHtml(settings.tagline) : ""}</div>
</div></body></html>`;
}

/* ============================================================
   FILE UPLOADS
============================================================ */
const uploadRoot = process.env.VERCEL
  ? path.join("/tmp", "prepshelf-uploads")
  : __dirname;
const PUBLIC_UPLOAD = process.env.VERCEL
  ? path.join(uploadRoot, "public", "uploads")
  : path.join(__dirname, "public", "uploads");
const PRIVATE_UPLOAD = process.env.VERCEL
  ? path.join(uploadRoot, "private-uploads")
  : path.join(__dirname, "private-uploads");
fs.mkdirSync(PUBLIC_UPLOAD, { recursive: true });
fs.mkdirSync(PRIVATE_UPLOAD, { recursive: true });

const uploadStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const scope = String(req.query.scope || req.body.scope || "public");
    cb(null, scope === "private" ? PRIVATE_UPLOAD : PUBLIC_UPLOAD);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safeExt = /^\.(pdf|png|jpg|jpeg|webp|gif)$/.test(ext) ? ext : ".bin";
    cb(
      null,
      Date.now() + "-" + Math.random().toString(36).slice(2, 8) + safeExt,
    );
  },
});
const uploadMw = multer({
  storage: uploadStorage,
  limits: { fileSize: 100 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = [
      "application/pdf",
      "image/png",
      "image/jpeg",
      "image/jpg",
      "image/webp",
      "image/gif",
    ].includes(file.mimetype);
    cb(ok ? null : new Error("Only PDF and image files allowed"), ok);
  },
});

app.post("/api/upload", auth, (req, res) => {
  uploadMw.single("file")(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    if (!req.file) return res.status(400).json({ error: "No file received" });
    const scope = String(req.query.scope || "public");
    const url =
      scope === "private"
        ? "/private/" + req.file.filename
        : "/uploads/" + req.file.filename;
    res.json({
      url,
      name: req.file.originalname,
      size: req.file.size,
      type: req.file.mimetype,
    });
  });
});

/* ============================================================
   PUBLIC API
============================================================ */
app.get("/api/exams", async (req, res) => {
  res.set("X-Robots-Tag", "noindex");
  try {
    const snap = await examsCol.orderBy("order").get();
    res.json(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/materials", async (req, res) => {
  res.set("X-Robots-Tag", "noindex");
  try {
    const snap = await materialsCol.orderBy("createdAt", "desc").get();
    res.json(snap.docs.map(publicMaterial));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/material/:id", async (req, res) => {
  res.set("X-Robots-Tag", "noindex");
  try {
    const doc = await materialsCol.doc(req.params.id).get();
    if (!doc.exists) return res.status(404).json({ error: "Not found" });
    res.json(publicMaterial(doc));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/settings", async (_req, res) => {
  res.set("X-Robots-Tag", "noindex");
  try {
    const s = (await getSettings()) || {};
    const safe = { ...s };
    delete safe.adminPassword;
    delete safe.razorpay;
    if (Array.isArray(safe.adminUsers)) {
      safe.adminUsers = safe.adminUsers.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        createdAt: u.createdAt,
      }));
    }
    safe.paymentsEnabled = PAYMENTS_ENABLED;
    safe.razorpay = { enabled: PAYMENTS_ENABLED };
    res.set("Cache-Control", "no-store");
    res.json(safe);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post(
  "/api/leads",
  rateLimit(60000, 5, (r) => r.ip),
  async (req, res) => {
    try {
      const contact = String((req.body && req.body.contact) || "").trim();
      if (!contact) return res.status(400).json({ error: "contact required" });
      const lead = { id: uid(), contact, createdAt: new Date().toISOString() };
      await leadsCol.doc(lead.id).set(lead);
      res.json(lead);
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "DB error" });
    }
  },
);

/* ============================================================
   COUPON
============================================================ */
app.post(
  "/api/coupon/validate",
  rateLimit(60000, 20, (r) => r.ip),
  async (req, res) => {
    try {
      const { code, materialId } = req.body || {};
      if (!code || !materialId)
        return res
          .status(400)
          .json({ valid: false, message: "Missing code or material" });
      const matDoc = await materialsCol.doc(materialId).get();
      if (!matDoc.exists)
        return res
          .status(404)
          .json({ valid: false, message: "Material not found" });
      const mat = matDoc.data();
      if (!(mat.price > 0))
        return res
          .status(400)
          .json({ valid: false, message: "This material is free" });
      const normalCode = String(code).trim().toUpperCase();
      const couponSnap = await couponsCol
        .where("code", "==", normalCode)
        .limit(1)
        .get();
      const coupon = couponSnap.empty ? null : couponSnap.docs[0].data();
      res.json(applyCoupon(coupon, mat.price));
    } catch (e) {
      console.error(e);
      res.status(500).json({ valid: false, message: "DB error" });
    }
  },
);

function applyCoupon(coupon, price) {
  if (!coupon) return { valid: false, message: "Invalid coupon code" };
  if (!coupon.active)
    return { valid: false, message: "This coupon is no longer active" };
  if (coupon.expiresAt && new Date(coupon.expiresAt).getTime() < Date.now())
    return { valid: false, message: "This coupon has expired" };
  if (coupon.maxUses && coupon.uses >= coupon.maxUses)
    return { valid: false, message: "This coupon has reached its usage limit" };
  if (coupon.minOrder && price < coupon.minOrder)
    return {
      valid: false,
      message: "Minimum order ₹" + coupon.minOrder + " required",
    };
  let discount = 0;
  if (coupon.type === "percent")
    discount = Math.round((price * coupon.value) / 100);
  else if (coupon.type === "flat") discount = Math.round(coupon.value);
  if (coupon.maxDiscount && discount > coupon.maxDiscount)
    discount = coupon.maxDiscount;
  if (discount > price) discount = price;
  const finalPrice = price - discount;
  return {
    valid: true,
    code: coupon.code,
    type: coupon.type,
    value: coupon.value,
    discount,
    finalPrice,
    message:
      coupon.type === "percent"
        ? coupon.value + "% off applied — you save ₹" + discount
        : "₹" + discount + " off applied",
  };
}

/* ============================================================
   PASS CHECKOUT + CONFIRM
============================================================ */
app.post(
  "/api/customer/passes/:planId/checkout",
  customerAuth,
  rateLimit(3600000, 10, (r) => "pass-ck-" + r.customer.userId),
  async (req, res) => {
    if (!razorpay)
      return res.status(503).json({ error: "Payments not configured" });
    try {
      const plan = await getEnabledPlan(req.params.planId);
      if (!plan) return res.status(404).json({ error: "Plan not available" });
      const amount = Math.round(Number(plan.price) * 100);
      if (!(amount > 0))
        return res.status(400).json({ error: "Invalid plan price" });

      const rzpOrder = await razorpay.orders.create({
        amount,
        currency: "INR",
        receipt: "pass_" + req.customer.userId + "_" + Date.now(),
        notes: {
          kind: "pass",
          userId: req.customer.userId,
          planId: plan.id,
        },
      });

      await ordersCol.doc(rzpOrder.id).set({
        orderId: rzpOrder.id,
        kind: "pass",
        planId: plan.id,
        planName: plan.name,
        durationDays: Number(plan.durationDays) || 30,
        originalPrice: Number(plan.price),
        finalAmount: Number(plan.price),
        amount: Number(plan.price),
        currency: "INR",
        couponCode: "",
        customerId: req.customer.userId,
        status: "created",
        providerOrderId: rzpOrder.id,
        createdAt: new Date().toISOString(),
      });

      res.json({
        orderId: rzpOrder.id,
        amount,
        currency: "INR",
        keyId: process.env.RAZORPAY_KEY_ID,
        plan: {
          id: plan.id,
          name: plan.name,
          durationDays: plan.durationDays,
        },
      });
    } catch (e) {
      console.error("pass checkout error:", e);
      res.status(500).json({ error: "Could not start checkout" });
    }
  },
);

app.post(
  "/api/customer/passes/confirm",
  customerAuth,
  rateLimit(60000, 20, (r) => "pass-cf-" + r.customer.userId),
  async (req, res) => {
    if (!razorpay)
      return res.status(503).json({ error: "Payments not configured" });
    try {
      const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
        req.body || {};
      if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature)
        return res.status(400).json({ error: "Missing payment details" });

      const expected = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(razorpay_order_id + "|" + razorpay_payment_id)
        .digest("hex");
      const a = Buffer.from(expected, "hex");
      const b = Buffer.from(String(razorpay_signature), "hex");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b))
        return res.status(400).json({ error: "Invalid signature" });

      const orderDoc = await ordersCol.doc(razorpay_order_id).get();
      if (!orderDoc.exists)
        return res.status(404).json({ error: "Order not found" });
      const order = orderDoc.data();
      if (order.customerId !== req.customer.userId)
        return res.status(403).json({ error: "Not your order" });
      if (order.kind !== "pass")
        return res.status(400).json({ error: "Not a pass order" });

      const payment = await razorpay.payments.fetch(razorpay_payment_id);
      if (!payment || !["captured", "authorized"].includes(payment.status))
        return res.status(400).json({ error: "Payment not captured" });
      if (Number(payment.amount) !== Math.round(Number(order.amount) * 100))
        return res.status(400).json({ error: "Amount mismatch" });

      const result = await fulfilPass(razorpay_order_id, razorpay_payment_id);
      if (!result.ok)
        return res
          .status(500)
          .json({ error: result.error || "Fulfilment failed" });

      const pass = await getCustomerPass(req.customer.userId);
      res.json({ ok: true, pass });
    } catch (e) {
      console.error("pass confirm error:", e);
      res.status(500).json({ error: "Verification failed" });
    }
  },
);

/* ============================================================
   DOWNLOAD GATE (single entry for free + pass + purchase)
============================================================ */
app.get(
  "/api/customer/materials/:id/download",
  customerAuth,
  rateLimit(3600000, 60, (r) => "dl-" + r.customer.userId),
  async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const matDoc = await materialsCol.doc(req.params.id).get();
      if (!matDoc.exists) return res.status(404).json({ error: "Not found" });
      const material = { id: matDoc.id, ...matDoc.data() };
      const custDoc = await customersCol.doc(req.customer.userId).get();
      if (!custDoc.exists)
        return res.status(401).json({ error: "unauthorized" });
      const customer = { id: custDoc.id, ...custDoc.data() };
      const check = await canDownload(customer, material);
      if (!check.ok) return res.status(check.code).json({ error: check.error });

      // Issue a short-lived token and redirect to the download handler
      const token = crypto.randomBytes(24).toString("hex");
      const expiresAt = Date.now() + 60 * 1000;
      await tokensCol.doc(token).set({
        token,
        orderId: null,
        materialId: req.params.id,
        customerId: req.customer.userId,
        via: check.via,
        free: check.via === "free",
        createdAt: Date.now(),
        expiresAt,
        downloads: 0,
      });
      res.redirect("/api/download/" + token);
    } catch (e) {
      console.error("material download error:", e);
      res.status(500).json({ error: "Download failed" });
    }
  },
);

/* ============================================================
   FREE REGISTER (legacy — requires login now)
============================================================ */
app.post(
  "/api/free/register",
  customerAuth,
  rateLimit(3600000, 20, (r) => "free-" + r.customer.userId),
  async (req, res) => {
    try {
      const { materialId } = req.body || {};
      if (!materialId)
        return res.status(400).json({ error: "materialId required" });
      const matDoc = await materialsCol.doc(materialId).get();
      if (!matDoc.exists)
        return res.status(404).json({ error: "Material not found" });
      const material = { id: matDoc.id, ...matDoc.data() };
      const custDoc = await customersCol.doc(req.customer.userId).get();
      if (!custDoc.exists)
        return res.status(401).json({ error: "unauthorized" });
      const customer = { id: custDoc.id, ...custDoc.data() };
      const check = await canDownload(customer, material);
      if (!check.ok) return res.status(check.code).json({ error: check.error });

      const token = crypto.randomBytes(24).toString("hex");
      const expiresAt = Date.now() + 60 * 60 * 1000;
      await tokensCol.doc(token).set({
        token,
        orderId: null,
        materialId,
        customerId: req.customer.userId,
        via: check.via,
        free: check.via === "free",
        createdAt: Date.now(),
        expiresAt,
        downloads: 0,
      });
      res.json({ ok: true, downloadUrl: "/api/download/" + token, expiresAt });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "DB error" });
    }
  },
);

/* ============================================================
   MATERIAL PURCHASE — ORDER + VERIFY
   Both require customer auth. Billing info still comes from the body
   so users can use a different billing name/email if needed.
============================================================ */
function validateCustomer(c) {
  if (!c || typeof c !== "object")
    return { ok: false, error: "Customer details required" };
  const name = String(c.name || "").trim();
  const email = String(c.email || "")
    .trim()
    .toLowerCase();
  const phone = String(c.phone || "").trim();
  if (name.length < 2 || name.length > 60)
    return {
      ok: false,
      error: "Please enter your full name (2–60 characters)",
    };
  if (!/^[A-Za-z\s.'-]+$/.test(name))
    return {
      ok: false,
      error: "Name can only contain letters, spaces, and . ' -",
    };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return { ok: false, error: "Please enter a valid email address" };
  if (email.length > 120) return { ok: false, error: "Email is too long" };
  const digits = phone.replace(/[^\d+]/g, "");
  const plain = digits.replace(/^\+/, "");
  if (plain.length < 10 || plain.length > 15)
    return { ok: false, error: "Phone must be 10–15 digits" };
  if (!/^\d+$/.test(plain))
    return { ok: false, error: "Phone can only contain digits" };
  return { ok: true, customer: { name, email, phone: digits } };
}

app.post(
  "/api/pay/order",
  customerAuth,
  rateLimit(60000, 10, (r) => "pay-order-" + r.customer.userId),
  async (req, res) => {
    if (!razorpay)
      return res.status(503).json({ error: "Payments not configured" });
    try {
      const { materialId, customer, couponCode } = req.body || {};
      const matDoc = await materialsCol.doc(materialId).get();
      if (!matDoc.exists)
        return res.status(404).json({ error: "Material not found" });
      const mat = matDoc.data();
      if (!(mat.price > 0))
        return res.status(400).json({ error: "This material is free" });
      if (mat.status === "draft")
        return res
          .status(400)
          .json({ error: "This material is not available" });

      const custDoc = await customersCol.doc(req.customer.userId).get();
      if (!custDoc.exists)
        return res.status(401).json({ error: "unauthorized" });
      const dbCust = custDoc.data();

      const clean = validateCustomer({
        name: (customer && customer.name) || dbCust.name || "",
        email: (customer && customer.email) || dbCust.email || "",
        phone: (customer && customer.phone) || "",
      });
      if (!clean.ok) return res.status(400).json({ error: clean.error });

      let discount = 0,
        finalAmount = mat.price,
        appliedCoupon = null;
      if (couponCode) {
        const couponSnap = await couponsCol
          .where("code", "==", String(couponCode).toUpperCase())
          .limit(1)
          .get();
        const coupon = couponSnap.empty ? null : couponSnap.docs[0].data();
        const r = applyCoupon(coupon, mat.price);
        if (!r.valid) return res.status(400).json({ error: r.message });
        discount = r.discount;
        finalAmount = r.finalPrice;
        appliedCoupon = r.code;
      }
      if (finalAmount < 1)
        return res.status(400).json({ error: "Final amount too small." });

      const order = await razorpay.orders.create({
        amount: finalAmount * 100,
        currency: "INR",
        receipt: "ps_" + materialId + "_" + Date.now(),
        notes: {
          materialId,
          materialTitle: mat.title,
          coupon: appliedCoupon || "",
          userId: req.customer.userId,
        },
      });
      await ordersCol.doc(order.id).set({
        orderId: order.id,
        kind: "material",
        materialId,
        materialTitle: mat.title,
        originalPrice: mat.price,
        discount,
        finalAmount,
        amount: finalAmount,
        couponCode: appliedCoupon,
        customer: clean.customer,
        customerId: req.customer.userId,
        status: "created",
        createdAt: new Date().toISOString(),
      });
      res.json({
        orderId: order.id,
        amount: order.amount,
        currency: order.currency,
        keyId: process.env.RAZORPAY_KEY_ID,
        material: { id: mat.id, title: mat.title, price: mat.price },
        customer: clean.customer,
        discount,
        finalAmount,
      });
    } catch (e) {
      console.error("razorpay order error:", e);
      res.status(500).json({ error: "Could not create order. Try again." });
    }
  },
);

app.post(
  "/api/pay/verify",
  customerAuth,
  rateLimit(60000, 20, (r) => "pay-verify-" + r.customer.userId),
  async (req, res) => {
    if (!razorpay)
      return res.status(503).json({ error: "Payments not configured" });
    try {
      const { orderId, paymentId, signature } = req.body || {};
      if (!orderId || !paymentId || !signature)
        return res.status(400).json({ error: "Missing payment details" });
      const orderDoc = await ordersCol.doc(orderId).get();
      if (!orderDoc.exists)
        return res.status(404).json({ error: "Order not found" });
      const order = orderDoc.data();
      if (order.customerId !== req.customer.userId)
        return res.status(403).json({ error: "Not your order" });

      const expected = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(orderId + "|" + paymentId)
        .digest("hex");
      const a = Buffer.from(expected, "hex");
      const b = Buffer.from(String(signature), "hex");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        await ordersCol
          .doc(orderId)
          .update({ status: "failed", failedReason: "Signature mismatch" });
        return res.status(400).json({ error: "Payment verification failed" });
      }

      if (order.status === "paid" && order.downloadToken) {
        const tDoc = await tokensCol.doc(order.downloadToken).get();
        if (tDoc.exists) {
          const t = tDoc.data();
          if (t.expiresAt > Date.now())
            return res.json({
              ok: true,
              downloadUrl: "/api/download/" + order.downloadToken,
              expiresAt: t.expiresAt,
            });
        }
      }

      if (order.couponCode) {
        const couponSnap = await couponsCol
          .where("code", "==", order.couponCode)
          .limit(1)
          .get();
        if (!couponSnap.empty) {
          const cDoc = couponSnap.docs[0];
          await couponsCol
            .doc(cDoc.id)
            .update({ uses: (cDoc.data().uses || 0) + 1 });
        }
      }

      const token = crypto.randomBytes(24).toString("hex");
      const expiresAt = Date.now() + 60 * 60 * 1000;
      await tokensCol.doc(token).set({
        token,
        orderId,
        materialId: order.materialId,
        customerId: req.customer.userId,
        createdAt: Date.now(),
        expiresAt,
        downloads: 0,
      });
      await ordersCol.doc(orderId).update({
        status: "paid",
        paymentId,
        paidAt: new Date().toISOString(),
        downloadToken: token,
      });
      res.json({ ok: true, downloadUrl: "/api/download/" + token, expiresAt });
    } catch (e) {
      console.error(e);
      res.status(500).json({ error: "Verification failed" });
    }
  },
);

/* ============================================================
   DOWNLOAD (token-based file stream)
============================================================ */
app.get("/api/download/:token", async (req, res) => {
  res.set("X-Robots-Tag", "noindex, nofollow");
  try {
    const tDoc = await tokensCol.doc(req.params.token).get();
    if (!tDoc.exists) return res.status(404).send("Invalid download link");
    const t = tDoc.data();
    if (t.expiresAt < Date.now())
      return res.status(410).send("This download link has expired");

    const mDoc = await materialsCol.doc(t.materialId).get();
    if (!mDoc.exists) return res.status(404).send("Material not found");
    const m = mDoc.data();

    const candidates = [];
    if (m.privateFileUrl) candidates.push(m.privateFileUrl);
    if (m.fileUrl && m.fileUrl !== m.privateFileUrl) candidates.push(m.fileUrl);

    let filePath = null,
      externalUrl = null;
    for (const url of candidates) {
      if (/^https?:\/\//i.test(url)) {
        externalUrl = externalUrl || url;
        continue;
      }
      const base = path.basename(String(url).split("?")[0]);
      if (!base) continue;
      for (const p of [
        path.join(PRIVATE_UPLOAD, base),
        path.join(PUBLIC_UPLOAD, base),
      ]) {
        if (fs.existsSync(p)) {
          const stat = fs.statSync(p);
          if (stat.isFile()) {
            filePath = p;
            break;
          }
        }
      }
      if (filePath) break;
    }
    if (!filePath && externalUrl) {
      await tokensCol
        .doc(req.params.token)
        .update({ downloads: (t.downloads || 0) + 1 });
      return res.redirect(externalUrl);
    }
    if (!filePath) {
      return res
        .status(404)
        .send(
          "The file for this product has not been uploaded yet. Please contact support with your order ID: " +
            (t.orderId || "(download)"),
        );
    }
    await tokensCol
      .doc(req.params.token)
      .update({ downloads: (t.downloads || 0) + 1 });

    const safeName =
      (m.title || "prepshelf")
        .replace(/[^\w\s.-]/g, "")
        .trim()
        .slice(0, 80) + ".pdf";
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="' + safeName + '"',
    );
    fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    console.error("Download route error:", e);
    res.status(500).send("Server error while preparing download");
  }
});

/* ============================================================
   ADMIN API
============================================================ */
function mapCustomerForAdmin(doc) {
  const u = doc.data();
  const now = Date.now();
  const hasActivePass =
    u.pass &&
    u.pass.status === "active" &&
    new Date(u.pass.expiresAt).getTime() > now;
  return {
    id: doc.id,
    name: u.name || "",
    email: u.email || "",
    provider: u.googleId ? "google" : "password",
    createdAt: u.createdAt || "",
    lastLoginAt: u.lastLoginAt || "",
    pass: hasActivePass
      ? { planId: u.pass.planId, expiresAt: u.pass.expiresAt }
      : null,
  };
}

app.get("/api/admin/all", auth, async (_req, res) => {
  try {
    const [
      examsSnap,
      materialsSnap,
      leadsSnap,
      couponsSnap,
      customersSnap,
      settings,
    ] = await Promise.all([
      examsCol.orderBy("order").get(),
      materialsCol.orderBy("createdAt", "desc").get(),
      leadsCol.orderBy("createdAt", "desc").get(),
      couponsCol.orderBy("createdAt", "desc").get(),
      customersCol.get(),
      getSettings(),
    ]);
    const clean = (snap) =>
      snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    const customers = customersSnap.docs
      .map(mapCustomerForAdmin)
      .sort((a, b) =>
        String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
      );
    const safeSettings = settings ? { ...settings } : {};
    delete safeSettings.adminPassword;
    delete safeSettings.razorpay;
    if (Array.isArray(safeSettings.adminUsers)) {
      safeSettings.adminUsers = safeSettings.adminUsers.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        createdAt: u.createdAt,
      }));
    }
    safeSettings.razorpay = { enabled: PAYMENTS_ENABLED };
    res.json({
      exams: clean(examsSnap),
      materials: clean(materialsSnap),
      leads: clean(leadsSnap),
      coupons: clean(couponsSnap),
      customers,
      settings: safeSettings,
      paymentsEnabled: PAYMENTS_ENABLED,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/admin/customers", auth, async (_req, res) => {
  try {
    const snap = await customersCol.get();
    const rows = snap.docs
      .map(mapCustomerForAdmin)
      .sort((a, b) =>
        String(b.createdAt || "").localeCompare(String(a.createdAt || "")),
      );
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/admin/customers/:id/orders", auth, async (req, res) => {
  try {
    const snap = await ordersCol.where("customerId", "==", req.params.id).get();
    res.json(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/admin/subscriptions", auth, async (_req, res) => {
  try {
    const snap = await customersCol.get();
    const now = Date.now();
    const rows = [];
    snap.docs.forEach((doc) => {
      const c = doc.data();
      if (!c.pass || c.pass.status !== "active") return;
      if (new Date(c.pass.expiresAt).getTime() <= now) return;
      rows.push({
        customerId: doc.id,
        name: c.name || "",
        email: c.email || "",
        planId: c.pass.planId,
        startedAt: c.pass.startedAt || null,
        expiresAt: c.pass.expiresAt,
      });
    });
    rows.sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)));
    res.json(rows);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

/* Grant a pass manually (useful for support / offline payments). */
app.post("/api/admin/passes/grant", auth, async (req, res) => {
  try {
    const { customerId, planId, days, extend } = req.body || {};
    if (!customerId)
      return res.status(400).json({ error: "customerId required" });
    const plan = planId ? await getEnabledPlan(planId) : null;
    const durationDays = Number(days) || (plan && plan.durationDays) || 30;
    if (!(durationDays >= 1 && durationDays <= 36500))
      return res.status(400).json({ error: "Invalid durationDays" });

    const custDoc = await customersCol.doc(customerId).get();
    if (!custDoc.exists)
      return res.status(404).json({ error: "Customer not found" });
    const c = custDoc.data();
    const now = new Date();
    const current = c.pass;
    const isActive =
      current &&
      current.status === "active" &&
      new Date(current.expiresAt) > now;
    const base = extend && isActive ? new Date(current.expiresAt) : now;
    const newExpiry = new Date(base.getTime() + durationDays * 864e5);

    await customersCol.doc(customerId).set(
      {
        pass: {
          planId: (plan && plan.id) || planId || "manual",
          status: "active",
          startedAt: isActive ? current.startedAt : now.toISOString(),
          expiresAt: newExpiry.toISOString(),
          grantedBy: "admin",
        },
      },
      { merge: true },
    );
    const pass = await getCustomerPass(customerId);
    res.json({ ok: true, pass });
  } catch (e) {
    console.error("admin grant pass error:", e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/admin/passes/revoke", auth, async (req, res) => {
  try {
    const { customerId } = req.body || {};
    if (!customerId)
      return res.status(400).json({ error: "customerId required" });
    const custDoc = await customersCol.doc(customerId).get();
    if (!custDoc.exists)
      return res.status(404).json({ error: "Customer not found" });
    const c = custDoc.data();
    if (!c.pass) return res.json({ ok: true });
    await customersCol
      .doc(customerId)
      .set({ pass: { ...c.pass, status: "cancelled" } }, { merge: true });
    res.json({ ok: true });
  } catch (e) {
    console.error("admin revoke pass error:", e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/exams", auth, async (req, res) => {
  try {
    const item = { ...req.body };
    item.id = item.id || slugify(item.name);
    item.updatedAt = new Date().toISOString();
    const doc = await examsCol.doc(item.id).get();
    if (doc.exists) {
      await examsCol.doc(item.id).set(item, { merge: true });
    } else {
      item.createdAt = item.createdAt || new Date().toISOString();
      await examsCol.doc(item.id).set(item);
    }
    res.json(item);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.delete("/api/exams/:id", auth, async (req, res) => {
  try {
    await examsCol.doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/materials", auth, async (req, res) => {
  try {
    const item = { ...req.body };
    item.id = item.id || slugify(item.title);
    item.updatedAt = new Date().toISOString();
    const doc = await materialsCol.doc(item.id).get();
    if (doc.exists) {
      await materialsCol.doc(item.id).set(item, { merge: true });
    } else {
      item.createdAt = item.createdAt || new Date().toISOString();
      await materialsCol.doc(item.id).set(item);
    }
    res.json(item);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.delete("/api/materials/:id", auth, async (req, res) => {
  try {
    await materialsCol.doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.put("/api/settings", auth, async (req, res) => {
  try {
    const patch = req.body || {};

    // Validate the pass config before saving
    if (patch.passes) {
      const v = validatePassesConfig(patch.passes);
      if (!v.ok) return res.status(400).json({ error: v.error });
    }

    if (patch.adminPassword && !looksHashed(patch.adminPassword)) {
      patch.adminPassword = hashPassword(patch.adminPassword);
    }
    if (Array.isArray(patch.adminUsers)) {
      const current = (await getSettings()) || {};
      const existing = Array.isArray(current.adminUsers)
        ? current.adminUsers
        : [];
      patch.adminUsers = patch.adminUsers.map((u) => {
        const old = existing.find((x) => x.id === u.id);
        if (old && old.password && !u.password) {
          return { ...u, password: old.password };
        }
        if (u.password && !looksHashed(u.password)) {
          return { ...u, password: hashPassword(u.password) };
        }
        return u;
      });
    }
    const merged = await saveSettings(patch);
    const safe = { ...merged };
    delete safe.adminPassword;
    delete safe.razorpay;
    if (Array.isArray(safe.adminUsers)) {
      safe.adminUsers = safe.adminUsers.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        createdAt: u.createdAt,
      }));
    }
    safe.razorpay = { enabled: PAYMENTS_ENABLED };
    res.json(safe);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/leads", auth, async (_req, res) => {
  try {
    const snap = await leadsCol.orderBy("createdAt", "desc").get();
    res.json(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.delete("/api/leads/:id", auth, async (req, res) => {
  try {
    await leadsCol.doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.delete("/api/leads", auth, async (_req, res) => {
  try {
    const snap = await leadsCol.get();
    const batch = db.batch();
    snap.docs.forEach((doc) => batch.delete(doc.ref));
    await batch.commit();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/coupons", auth, async (_req, res) => {
  try {
    const snap = await couponsCol.orderBy("createdAt", "desc").get();
    res.json(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/coupons", auth, async (req, res) => {
  try {
    const item = { ...req.body };
    item.code = String(item.code || "")
      .trim()
      .toUpperCase();
    if (!item.code) return res.status(400).json({ error: "Code required" });
    item.id = item.id || slugify(item.code);
    item.uses = item.uses || 0;
    item.active = item.active !== false;
    item.updatedAt = new Date().toISOString();
    const doc = await couponsCol.doc(item.id).get();
    if (doc.exists) {
      await couponsCol.doc(item.id).set(item, { merge: true });
    } else {
      item.createdAt = new Date().toISOString();
      await couponsCol.doc(item.id).set(item);
    }
    res.json(item);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.delete("/api/coupons/:id", auth, async (req, res) => {
  try {
    await couponsCol.doc(req.params.id).delete();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/payments", auth, async (_req, res) => {
  try {
    const snap = await ordersCol.orderBy("createdAt", "desc").get();
    res.json(snap.docs.map((doc) => ({ id: doc.id, ...doc.data() })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

async function deleteOrderById(id) {
  const doc = await ordersCol.doc(id).get();
  if (doc.exists) {
    await ordersCol.doc(id).delete();
    return true;
  }
  const snap = await ordersCol.where("orderId", "==", id).limit(1).get();
  if (!snap.empty) {
    await snap.docs[0].ref.delete();
    return true;
  }
  return false;
}

app.delete("/api/payments/:id", auth, async (req, res) => {
  try {
    const ok = await deleteOrderById(req.params.id);
    if (!ok) return res.status(404).json({ error: "Order not found" });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.delete("/api/orders/:id", auth, async (req, res) => {
  try {
    const ok = await deleteOrderById(req.params.id);
    if (!ok) return res.status(404).json({ error: "Order not found" });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.get("/api/export", auth, async (_req, res) => {
  try {
    const [
      examsSnap,
      materialsSnap,
      leadsSnap,
      couponsSnap,
      settings,
      ordersSnap,
      customersSnap,
    ] = await Promise.all([
      examsCol.get(),
      materialsCol.get(),
      leadsCol.get(),
      couponsCol.get(),
      getSettings(),
      ordersCol.get(),
      customersCol.get(),
    ]);
    const clean = (snap) =>
      snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
    const safe = settings ? { ...settings } : {};
    delete safe.adminPassword;
    delete safe.razorpay;
    if (Array.isArray(safe.adminUsers)) {
      safe.adminUsers = safe.adminUsers.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        createdAt: u.createdAt,
      }));
    }
    res.json({
      exams: clean(examsSnap),
      materials: clean(materialsSnap),
      leads: clean(leadsSnap),
      coupons: clean(couponsSnap),
      orders: clean(ordersSnap),
      customers: customersSnap.docs.map((doc) => {
        const u = doc.data();
        return {
          id: doc.id,
          name: u.name,
          email: u.email,
          createdAt: u.createdAt,
          lastLoginAt: u.lastLoginAt,
          googleId: u.googleId || "",
          pass: u.pass || null,
        };
      }),
      settings: safe,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/import", auth, async (req, res) => {
  try {
    const data = req.body || {};
    if (data.settings && data.settings.passes) {
      const v = validatePassesConfig(data.settings.passes);
      if (!v.ok) return res.status(400).json({ error: v.error });
    }
    const writeAll = async (col, arr) => {
      if (!Array.isArray(arr)) return;
      const existing = await col.get();
      const batch = db.batch();
      existing.docs.forEach((doc) => batch.delete(doc.ref));
      arr.forEach((item) => batch.set(col.doc(item.id), item));
      await batch.commit();
    };
    await writeAll(examsCol, data.exams);
    await writeAll(materialsCol, data.materials);
    await writeAll(leadsCol, data.leads);
    await writeAll(couponsCol, data.coupons);
    if (data.settings) {
      const patch = { ...data.settings };
      if (patch.adminPassword && !looksHashed(patch.adminPassword)) {
        patch.adminPassword = hashPassword(patch.adminPassword);
      }
      if (Array.isArray(patch.adminUsers)) {
        patch.adminUsers = patch.adminUsers.map((u) => {
          if (u.password && !looksHashed(u.password)) {
            return { ...u, password: hashPassword(u.password) };
          }
          return u;
        });
      }
      await saveSettings(patch);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

app.post("/api/reset", auth, async (_req, res) => {
  try {
    const cols = [
      examsCol,
      materialsCol,
      leadsCol,
      couponsCol,
      ordersCol,
      tokensCol,
      settingsCol,
    ];
    for (const col of cols) {
      const snap = await col.get();
      const batch = db.batch();
      snap.docs.forEach((doc) => batch.delete(doc.ref));
      await batch.commit();
    }
    await ensureSeed();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "DB error" });
  }
});

/* ============================================================
   STATIC
   Guard /uploads so only image files can be served publicly.
   PDFs must go through /api/download/:token.
============================================================ */
app.use("/admin", express.static(path.join(__dirname, "admin")));
app.get("/admin", (_req, res) => res.redirect("/admin/admin.html"));
app.get("/admin/", (_req, res) => res.redirect("/admin/admin.html"));

app.use(
  "/uploads",
  (req, res, next) => {
    const isImage = /\.(png|jpg|jpeg|webp|gif)$/i.test(req.path);
    if (!isImage) return res.status(403).send("Forbidden");
    next();
  },
  express.static(PUBLIC_UPLOAD, {
    setHeaders: (res) => res.setHeader("X-Robots-Tag", "noindex"),
  }),
);

// Private uploads are never served statically — only via /api/download/:token.
app.use("/private", (req, res) => res.status(403).send("Forbidden"));

app.use(express.static(path.join(__dirname, "public")));

app.get("/robots.txt", (_req, res) => {
  res.type("text/plain").send(
    `User-agent: *
Allow: /
Disallow: /admin/
Disallow: /api/
Disallow: /private/
Disallow: /uploads/
Disallow: /pay.html
`,
  );
});

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  if (req.path.startsWith("/admin/")) return next();
  if (req.path.startsWith("/private/")) return next();
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* ============================================================
   START
============================================================ */
module.exports = app;

if (require.main === module) {
  (async function start() {
    try {
      console.log("🔌 Connecting to Firestore...");
      await ensureSeed();

      app.listen(PORT, () => {
        console.log("");
        console.log("  🚀  PrepShelf running");
        console.log("      Site:    http://localhost:" + PORT);
        console.log("      Admin:   http://localhost:" + PORT + "/admin");
        console.log(
          "      Pay:     http://localhost:" +
            PORT +
            "/pay.html?id=<material-id>",
        );
        console.log(
          "      Pass:    http://localhost:" +
            PORT +
            "/pay.html?plan=<plan-id>",
        );
        console.log("      Passwd:  " + ADMIN_PASSWORD);
        console.log(
          "      Pay:     " +
            (PAYMENTS_ENABLED
              ? "💳 Razorpay ENABLED"
              : "❌ Razorpay not configured"),
        );
        console.log(
          "      Webhook: " +
            (process.env.RAZORPAY_WEBHOOK_SECRET
              ? "✅ configured"
              : "⚠  RAZORPAY_WEBHOOK_SECRET not set"),
        );
        console.log("");
      });
    } catch (e) {
      console.error("❌ Startup failed:", e.message);
      process.exit(1);
    }
  })();
}
