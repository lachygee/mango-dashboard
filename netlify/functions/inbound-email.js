// Inbound agency email → Firestore "quoteRequests".
//
// CloudMailin (JSON Normalized format) POSTs each email here:
//   https://mangodashboard.netlify.app/.netlify/functions/inbound-email?token=<INBOUND_SECRET>
//
// Env vars (set in Netlify → Site configuration → Environment variables):
//   INBOUND_SECRET            shared secret, must match the ?token= query param
//   ANTHROPIC_API_KEY         used to extract structured fields from the email
//   FIREBASE_SERVICE_ACCOUNT  service account key JSON for mango-dashboard-ae415, as one string
//   FIREBASE_STORAGE_BUCKET   optional, defaults to mango-dashboard-ae415.firebasestorage.app
//
// Response codes matter to CloudMailin: 2xx = accepted, 4xx = bounce (no retry),
// 5xx = temporary failure (CloudMailin retries). So we only return 5xx when the
// email could NOT be saved; once it is in Firestore we always return 200.
//
// Attachments: their contents never go into Firestore. PDFs are saved to Firebase
// Storage (and read by the AI); every attachment is listed by name and size.
// If CloudMailin's attachment store is on, attachments arrive as links to files
// it has already uploaded into our bucket instead of base64 content.
//
// If saving the full record fails for any reason, a minimal card (sender,
// subject, "email too large, check Outlook") is saved so nothing is dropped.

const { getStorage } = require("firebase-admin/storage");
const { Timestamp, FieldValue } = require("firebase-admin/firestore");
const {
  crypto, getApp, getDb, bucketName, json, safeFileName,
  extractFields, routeEmail, buildPendingJob, describeAiError,
  EXTRACTION_SCHEMA,
} = require("../lib/shared");

const COLLECTION = "quoteRequests";
const PENDING_COLLECTION = "pendingJobs";
const ATTACHMENT_PREFIX = "emailAttachments";
// Firestore docs max out at 1 MiB. The body is stored on the quote request AND
// copied to the pending job, so keep it small. Measured in UTF-8 bytes.
const MAX_STORED_BODY_BYTES = 100000;
// PDFs sent to the AI (the API accepts up to 32 MB per request).
const MAX_AI_PDFS = 5;
const MAX_AI_PDF_BYTES = 20 * 1024 * 1024;
const MAX_LISTED_ATTACHMENTS = 50;

// ── Firebase ─────────────────────────────────────────────────────────────────

function getBucket() {
  return getStorage(getApp()).bucket(bucketName());
}

// ── Attachments ──────────────────────────────────────────────────────────────

function isPdf(att) {
  const type = String(att.content_type || "").toLowerCase();
  const name = String(att.file_name || "").toLowerCase();
  return type.includes("application/pdf") || name.endsWith(".pdf");
}

// Firebase download URL: works without the client SDK and without opening the
// bucket up in Storage rules. The random token is what grants access.
function downloadUrl(path, token) {
  return `https://firebasestorage.googleapis.com/v0/b/${bucketName()}/o/` +
    `${encodeURIComponent(path)}?alt=media&token=${token}`;
}

// If a CloudMailin attachment store URL points into our bucket, return the object path.
function objectPathInOurBucket(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const bucket = bucketName();
  const path = decodeURIComponent(u.pathname);
  if ((u.hostname === "storage.googleapis.com" || u.hostname === "storage.cloud.google.com") &&
      path.startsWith(`/${bucket}/`)) {
    return path.slice(bucket.length + 2);
  }
  if (u.hostname === `${bucket}.storage.googleapis.com`) return path.slice(1);
  if (u.protocol === "gs:" && u.hostname === bucket) return path.slice(1);
  return null;
}

async function fetchBytes(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching attachment`);
  return Buffer.from(await res.arrayBuffer());
}

// Turns CloudMailin's attachments array into Firestore-safe metadata (no
// contents), saving PDFs to Storage. Returns the metadata plus the PDF bytes
// for the AI. Never throws: a failure on one attachment is recorded on it.
async function processAttachments(rawAttachments, docId) {
  const list = Array.isArray(rawAttachments) ? rawAttachments : [];
  const meta = [];
  const pdfs = [];
  let pdfBytesForAi = 0;
  let inlineSkipped = 0;

  await Promise.all(list.map(async (att, i) => {
    if (!att || typeof att !== "object") return;
    const pdf = isPdf(att);
    // Inline images are almost always signature logos: count them, don't list them.
    if (!pdf && att.disposition === "inline") { inlineSkipped++; return; }

    const name = safeFileName(att.file_name, `attachment-${i + 1}${pdf ? ".pdf" : ""}`);
    const content = typeof att.content === "string" && att.content ? Buffer.from(att.content, "base64") : null;
    const item = {
      name,
      contentType: String(att.content_type || ""),
      size: Number(att.size) || (content ? content.length : 0),
      isPdf: pdf,
    };
    meta[i] = item;

    try {
      const storePath = att.url ? objectPathInOurBucket(att.url) : null;
      if (storePath) {
        // Already in our bucket via CloudMailin's attachment store: add a download token.
        const file = getBucket().file(storePath);
        const token = crypto.randomUUID();
        await file.setMetadata({
          contentDisposition: `inline; filename="${name.replace(/"/g, "")}"`,
          metadata: { firebaseStorageDownloadTokens: token },
        });
        item.storagePath = storePath;
        item.url = downloadUrl(storePath, token);
        if (pdf) {
          const [bytes] = await file.download();
          if (!item.size) item.size = bytes.length;
          pdfs.push({ index: i, name, bytes });
        }
      } else if (pdf) {
        const bytes = content || (att.url ? await fetchBytes(att.url, 10000) : null);
        if (!bytes) throw new Error("no content or url");
        if (!item.size) item.size = bytes.length;
        // Read by the AI even if the Storage upload below fails.
        pdfs.push({ index: i, name, bytes });
        const path = `${ATTACHMENT_PREFIX}/${docId}/${i + 1}_${name}`;
        const token = crypto.randomUUID();
        await getBucket().file(path).save(bytes, {
          resumable: false,
          contentType: "application/pdf",
          metadata: {
            contentDisposition: `inline; filename="${name.replace(/"/g, "")}"`,
            metadata: { firebaseStorageDownloadTokens: token },
          },
        });
        item.storagePath = path;
        item.url = downloadUrl(path, token);
      } else if (att.url) {
        item.url = String(att.url); // some other store; keep the link as given
      }
    } catch (e) {
      item.error = (e && e.message ? e.message : String(e)).slice(0, 300);
      console.error(`[inbound-email] Attachment "${name}" on ${docId} failed: ${item.error}`);
    }
  }));

  // Pick PDFs for the AI in email order, within the size cap.
  const aiPdfs = [];
  for (const p of pdfs.sort((a, b) => a.index - b.index)) {
    if (aiPdfs.length >= MAX_AI_PDFS || pdfBytesForAi + p.bytes.length > MAX_AI_PDF_BYTES) continue;
    pdfBytesForAi += p.bytes.length;
    aiPdfs.push(p);
  }

  return {
    attachments: meta.filter(Boolean).slice(0, MAX_LISTED_ATTACHMENTS),
    inlineSkipped,
    aiPdfs,
  };
}

// Truncate to a UTF-8 byte budget without leaving half a character at the end.
function truncateBytes(text, maxBytes) {
  const buf = Buffer.from(String(text || ""), "utf8");
  if (buf.length <= maxBytes) return { text: String(text || ""), truncated: false };
  return { text: buf.subarray(0, maxBytes).toString("utf8").replace(/�+$/, ""), truncated: true };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// CloudMailin normalises header names to lowercase with underscores
// ("message_id"), but accept the raw spellings too. Repeated headers arrive
// as arrays; take the first.
function getHeader(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const wanted = name.toLowerCase().replace(/-/g, "_");
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase().replace(/-/g, "_") === wanted) {
      const val = Array.isArray(v) ? v[0] : v;
      return val == null ? "" : String(val).trim();
    }
  }
  return "";
}

function extractAddress(fromHeader) {
  if (!fromHeader) return "";
  const angle = fromHeader.match(/<([^>]+)>/);
  if (angle) return angle[1].trim().toLowerCase();
  const bare = fromHeader.match(/[^\s"<>,;]+@[^\s"<>,;]+/);
  return bare ? bare[0].toLowerCase() : fromHeader.trim().toLowerCase();
}

// Firestore doc IDs: no "/", not "." or "..", not "__*__", max 1500 bytes.
function sanitiseDocId(messageId) {
  let id = String(messageId || "")
    .trim()
    .replace(/^<|>$/g, "")
    .replace(/[^A-Za-z0-9._@+=-]/g, "_")
    .replace(/^_+|_+$/g, "");
  if (/^__.*__$/.test(id)) id = "m" + id;
  if (!id || id === "." || id === "..") return "";
  if (id.length > 400) {
    id = id.slice(0, 300) + "_" + crypto.createHash("sha1").update(id).digest("hex");
  }
  return id;
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseDateHeader(dateHeader) {
  const d = dateHeader ? new Date(dateHeader) : null;
  return d && !isNaN(d) ? d : new Date();
}

// ── Token check ──────────────────────────────────────────────────────────────

// Raw "token=..." value straight from the query string, before any decoding.
function rawTokenParam(event) {
  let raw = typeof event.rawQuery === "string" ? event.rawQuery : null;
  if (raw == null && event.rawUrl) {
    const i = event.rawUrl.indexOf("?");
    raw = i >= 0 ? event.rawUrl.slice(i + 1).split("#")[0] : "";
  }
  if (!raw) return null;
  for (const part of raw.split("&")) {
    const eq = part.indexOf("=");
    const name = eq >= 0 ? part.slice(0, eq) : part;
    if (name.trim().toLowerCase() === "token") return eq >= 0 ? part.slice(eq + 1) : "";
  }
  return null;
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Every reasonable reading of the token the sender put in the URL. A secret
// containing punctuation may arrive percent-encoded or not, and "+" may or may
// not have been turned into a space, depending on how the URL was entered. All
// of these come from the request itself, so accepting any of them doesn't
// weaken the check: the sender still needs the exact secret.
function tokenCandidates(event) {
  const out = new Set();
  const qs = event.queryStringParameters || {};
  for (const [k, v] of Object.entries(qs)) {
    if (k.trim().toLowerCase() === "token" && v != null) out.add(String(v));
  }
  const raw = rawTokenParam(event);
  if (raw != null) {
    out.add(raw);
    out.add(safeDecode(raw));
    out.add(safeDecode(raw.replace(/\+/g, "%20")));
  }
  return [...out].map(t => t.trim()).filter(Boolean);
}

// Explains a rejection in the logs without ever printing the secret or token.
function logTokenRejection(event, candidates, secret) {
  const qs = event.queryStringParameters || {};
  const info = {
    queryParamNames: Object.keys(qs),
    tokenParamPresent: candidates.length > 0,
    tokenLengths: candidates.map(t => t.length),
    secretLength: secret.length,
    rawSecretHadWhitespace: process.env.INBOUND_SECRET !== secret,
    hasAuthorizationHeader: !!(event.headers && (event.headers.authorization || event.headers.Authorization)),
    userAgent: (event.headers && (event.headers["user-agent"] || event.headers["User-Agent"])) || "",
  };
  if (candidates.length && candidates.every(t => t.length === secret.length)) {
    info.hint = "token has the right length but different characters";
  } else if (candidates.some(t => t.length < secret.length && secret.startsWith(t))) {
    info.hint = "token is a cut-off prefix of the secret: an unencoded &, # or % in the URL likely truncated it";
  } else if (!candidates.length) {
    info.hint = "no token query param: check the CloudMailin target URL ends with ?token=...";
  }
  console.warn("[inbound-email] Rejected request: token mismatch " + JSON.stringify(info));
}

// ── Handler ──────────────────────────────────────────────────────────────────

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  const secret = (process.env.INBOUND_SECRET || "").trim();
  if (!secret) {
    console.error("[inbound-email] INBOUND_SECRET env var is not set; rejecting all requests");
    return json(401, { error: "Unauthorized" });
  }
  const candidates = tokenCandidates(event);
  if (!candidates.some(t => safeEqual(t, secret))) {
    logTokenRejection(event, candidates, secret);
    return json(401, { error: "Unauthorized" });
  }

  let payload = null;
  let rawBody = "";
  try {
    rawBody = event.isBase64Encoded
      ? Buffer.from(event.body || "", "base64").toString("utf8")
      : event.body || "";
    payload = JSON.parse(rawBody);
    if (!payload || typeof payload !== "object") throw new Error("body is not a JSON object");
  } catch (e) {
    // Authenticated but unreadable (e.g. cut off). Save what we can rather than drop it.
    console.error("[inbound-email] Body is not valid JSON, saving a minimal card:", e.message);
    return saveMinimalCard({
      fromAddress: extractAddress(matchJsonString(rawBody, "from")),
      subject: matchJsonString(rawBody, "subject"),
      reason: "Request body could not be read: " + e.message,
      docId: "unreadable_" + crypto.createHash("sha256").update(rawBody.slice(0, 20000)).digest("hex"),
    });
  }

  const headers = payload.headers || {};
  const envelope = payload.envelope || {};

  const fromHeader = getHeader(headers, "from");
  const fromAddress = extractAddress(fromHeader) || extractAddress(envelope.from || "");
  const subject = getHeader(headers, "subject");
  const dateHeader = getHeader(headers, "date");
  const messageId = getHeader(headers, "message_id");
  const receivedAt = parseDateHeader(dateHeader);

  const plain = typeof payload.plain === "string" ? payload.plain : "";
  const bodyText = plain.trim() ? plain : htmlToText(payload.html);

  // Doc ID from Message-ID; fall back to a hash of sender/subject/date/body so
  // a CloudMailin retry of the same email still dedupes.
  let docId = sanitiseDocId(messageId);
  if (!docId) {
    docId = "nomsgid_" + crypto
      .createHash("sha256")
      .update([fromAddress, subject, dateHeader, bodyText.slice(0, 2000)].join("\n"))
      .digest("hex");
    console.warn(`[inbound-email] No Message-ID header; using ${docId}`);
  }

  let firestore, ref;
  try {
    firestore = getDb();
    ref = firestore.collection(COLLECTION).doc(docId);
    const existing = await ref.get();
    if (existing.exists) {
      console.log(`[inbound-email] Duplicate ${docId}, skipping`);
      return json(200, { ok: true, duplicate: true, id: docId });
    }
  } catch (e) {
    console.error("[inbound-email] Firestore unavailable, asking CloudMailin to retry:", e);
    return json(500, { error: "Storage unavailable" });
  }

  const minimal = (reason, attachments) => saveMinimalCard({
    docId, fromAddress, fromHeader, subject, messageId, receivedAt, reason, attachments,
  });

  let doc, route, reason, extracted = null, aiError = null, attachments = [], pdfCount = 0;
  try {
    const att = await processAttachments(payload.attachments, docId);
    attachments = att.attachments;
    pdfCount = att.aiPdfs.length;

    try {
      extracted = await extractFields({ subject, bodyText, fromAddress, pdfs: att.aiPdfs });
    } catch (e) {
      aiError = describeAiError(e);
      console.error(`[inbound-email] AI extraction failed for ${docId}: ${aiError}`);
    }

    const { text: storedBody, truncated: bodyTruncated } = truncateBytes(bodyText, MAX_STORED_BODY_BYTES);

    doc = {
      agencyName:      extracted ? extracted.agencyName : "",
      contactName:     extracted ? extracted.contactName : "",
      contactPhone:    extracted ? extracted.contactPhone : "",
      contactEmail:    extracted ? extracted.contactEmail : fromAddress,
      propertyAddress: extracted ? extracted.propertyAddress : "",
      jobDescription:  extracted ? extracted.jobDescription : "",
      accessNotes:     extracted ? extracted.accessNotes : "",
      requestedBy:     extracted ? extracted.requestedBy : null,
      isWorkRequest:   extracted ? extracted.emailType !== "other" : true,
      emailType:       extracted ? extracted.emailType : null,
      emailTypeConfidence: extracted ? extracted.emailTypeConfidence : null,
      fromAddress,
      fromHeader,
      subject,
      messageId,
      bodyText: storedBody,
      bodyTruncated,
      attachments,
      inlineImagesSkipped: att.inlineSkipped,
      pdfsReadByAi: pdfCount,
      receivedAt: Timestamp.fromDate(receivedAt),
      status: "new",
      aiExtracted: !!extracted,
      aiError,
      createdAt: FieldValue.serverTimestamp(),
    };

    ({ route, reason } = routeEmail(extracted));
    doc.routedTo = route === "pending" ? "pendingJobs" : "quoteRequests";
    doc.routingReason = reason;
    if (route === "dismiss") doc.status = "dismissed";

    let pendingRef = null;
    // create() fails if the doc already exists, closing the race where two
    // deliveries of the same email arrive together. The quoteRequests doc is
    // always written (it is the dedupe record and lets a work order be moved
    // back to To Quote); for a work order it is written already converted,
    // together with the pending job, in one atomic batch.
    if (route === "pending") {
      pendingRef = firestore.collection(PENDING_COLLECTION).doc();
      doc.status = "converted";
      doc.pendingJobId = pendingRef.id;
      const batch = firestore.batch();
      batch.create(ref, doc);
      batch.create(pendingRef, buildPendingJob(extracted, { docId, storedBody, fromAddress, subject, attachments }));
      await batch.commit();
    } else {
      await ref.create(doc);
    }

    console.log(
      `[inbound-email] Saved ${docId} from ${fromAddress} status=${doc.status}` +
      ` type=${doc.emailType || "unknown"}/${doc.emailTypeConfidence || "-"} route=${route} (${reason})` +
      ` attachments=${attachments.length} pdfsToAi=${pdfCount}` +
      (pendingRef ? ` pendingJob=${pendingRef.id}` : "") +
      (aiError ? " (raw only, AI failed)" : "")
    );
    return json(200, { ok: true, id: docId, status: doc.status, route, pendingJobId: pendingRef ? pendingRef.id : null });
  } catch (e) {
    if (e && (e.code === 6 || e.code === "already-exists")) {
      console.log(`[inbound-email] Duplicate ${docId} (concurrent delivery), skipping`);
      return json(200, { ok: true, duplicate: true, id: docId });
    }
    console.error(`[inbound-email] Failed to save full record for ${docId}, saving a minimal card:`, e);
    return minimal((e && e.message ? e.message : String(e)).slice(0, 500), attachments);
  }
};

// Best-effort "key":"value" lookup in a body that isn't valid JSON.
function matchJsonString(raw, key) {
  const m = String(raw || "").match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){0,500})"`, "i"));
  if (!m) return "";
  try { return JSON.parse(`"${m[1]}"`); } catch { return m[1]; }
}

// Last resort: a card with just sender and subject so the email isn't lost.
// Returns 500 (CloudMailin retries) only if even this can't be saved.
async function saveMinimalCard({ docId, fromAddress = "", fromHeader = "", subject = "", messageId = "", receivedAt, reason, attachments = [] }) {
  const card = {
    agencyName: "", contactName: "", contactPhone: "", contactEmail: fromAddress,
    propertyAddress: "", jobDescription: "", accessNotes: "", requestedBy: null,
    isWorkRequest: true, emailType: null, emailTypeConfidence: null,
    fromAddress, fromHeader, subject, messageId,
    bodyText: "", bodyTruncated: false,
    // Names and sizes only, and only if small enough to be safe.
    attachments: JSON.stringify(attachments).length < 50000 ? attachments : [],
    receivedAt: Timestamp.fromDate(receivedAt || new Date()),
    status: "new",
    aiExtracted: false,
    aiError: null,
    tooLarge: true,
    saveError: String(reason || "").slice(0, 500),
    routedTo: "quoteRequests",
    routingReason: "could not save the full email",
    createdAt: FieldValue.serverTimestamp(),
  };
  try {
    await getDb().collection(COLLECTION).doc(docId).create(card);
    console.warn(`[inbound-email] Saved MINIMAL card ${docId} from ${fromAddress}: ${card.saveError}`);
    return json(200, { ok: true, id: docId, minimal: true });
  } catch (e) {
    if (e && (e.code === 6 || e.code === "already-exists")) {
      return json(200, { ok: true, duplicate: true, id: docId });
    }
    console.error(`[inbound-email] Could not save even a minimal card for ${docId}, asking CloudMailin to retry:`, e);
    return json(500, { error: "Failed to save email" });
  }
}

exports._internals = {
  routeEmail, buildPendingJob, EXTRACTION_SCHEMA, truncateBytes, objectPathInOurBucket,
  processAttachments, matchJsonString, isPdf,
};
