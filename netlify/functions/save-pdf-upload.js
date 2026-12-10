// Saves a reviewed PDF upload from the dashboard, writing the same records the
// inbound-email function writes for an email (same collections, same fields,
// same builders), with source "pdf_upload" and needsReview false.
//
// It runs on the server because Firestore rules only let the Admin SDK create
// quoteRequests docs; the dashboard can read and edit them but not create them.
//
// POST JSON, with "Authorization: Bearer <Firebase ID token>":
//   { fileName, destination: "pending" | "quote", fields: {...}, aiType, aiConfidence }
//
// The PDF itself is not stored, only its file name.

const { Timestamp, FieldValue } = require("firebase-admin/firestore");
const {
  crypto, json, verifyUser, getDb, safeFileName, normaliseExtracted, buildPendingJob,
} = require("../lib/shared");

const COLLECTION = "quoteRequests";
const PENDING_COLLECTION = "pendingJobs";
const MAX_FIELD_CHARS = 20000;

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  const user = await verifyUser(event);
  if (!user) return json(401, { error: "Please sign in again, then retry." });

  let body;
  try {
    body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "");
    if (!body || typeof body !== "object") throw new Error("not an object");
  } catch {
    return json(400, { error: "The request could not be read." });
  }

  const destination = body.destination === "pending" ? "pending" : body.destination === "quote" ? "quote" : null;
  if (!destination) return json(400, { error: "Choose Pending Jobs or To Quote." });

  const fileName = safeFileName(body.fileName, "upload.pdf");
  const rawFields = body.fields && typeof body.fields === "object" ? body.fields : {};
  const clipped = {};
  for (const [k, v] of Object.entries(rawFields)) clipped[k] = typeof v === "string" ? v.slice(0, MAX_FIELD_CHARS) : v;
  // The AI's classification is kept for the record; the user's choice decides where it goes.
  const extracted = normaliseExtracted({ ...clipped, emailType: body.aiType, emailTypeConfidence: body.aiConfidence });

  if (!extracted.agencyName && !extracted.contactName && !extracted.propertyAddress) {
    return json(400, { error: "Fill in at least the agency, contact or property address." });
  }

  const subject = `Uploaded PDF: ${fileName}`;
  const uploadExtras = {
    source: "pdf_upload",
    needsReview: false,
    pdfFileName: fileName,
    uploadedBy: user.email || user.uid,
  };

  const firestore = getDb();
  const ref = firestore.collection(COLLECTION).doc("pdf_" + crypto.randomUUID());

  // Same shape as the quoteRequests doc inbound-email writes.
  const doc = {
    agencyName:      extracted.agencyName,
    contactName:     extracted.contactName,
    contactPhone:    extracted.contactPhone,
    contactEmail:    extracted.contactEmail,
    propertyAddress: extracted.propertyAddress,
    jobDescription:  extracted.jobDescription,
    accessNotes:     extracted.accessNotes,
    requestedBy:     extracted.requestedBy,
    isWorkRequest:   true,
    emailType:       extracted.emailType,
    emailTypeConfidence: extracted.emailTypeConfidence,
    fromAddress:     "",
    fromHeader:      "",
    subject,
    messageId:       "",
    bodyText:        "",
    bodyTruncated:   false,
    attachments:     [],
    inlineImagesSkipped: 0,
    pdfsReadByAi:    1,
    receivedAt:      Timestamp.now(),
    status:          "new",
    aiExtracted:     true,
    aiError:         null,
    routedTo:        destination === "pending" ? "pendingJobs" : "quoteRequests",
    routingReason:   "chosen by staff when the PDF was uploaded",
    ...uploadExtras,
    createdAt:       FieldValue.serverTimestamp(),
  };

  try {
    let pendingRef = null;
    if (destination === "pending") {
      // As inbound-email does for a work order: the quote request is written
      // already converted, together with the pending job, in one batch.
      pendingRef = firestore.collection(PENDING_COLLECTION).doc();
      doc.status = "converted";
      doc.pendingJobId = pendingRef.id;
      const pending = buildPendingJob(extracted, {
        docId: ref.id, storedBody: "", fromAddress: "", subject, attachments: [],
        source: "pdf_upload", needsReview: false, extra: { pdfFileName: fileName, uploadedBy: uploadExtras.uploadedBy },
      });
      const batch = firestore.batch();
      batch.create(ref, doc);
      batch.create(pendingRef, pending);
      await batch.commit();
    } else {
      await ref.create(doc);
    }
    console.log(
      `[save-pdf-upload] ${fileName} by ${uploadExtras.uploadedBy} -> ${destination}` +
      ` quote=${ref.id}${pendingRef ? ` pendingJob=${pendingRef.id}` : ""}`
    );
    return json(200, { ok: true, destination, quoteRequestId: ref.id, pendingJobId: pendingRef ? pendingRef.id : null });
  } catch (e) {
    console.error(`[save-pdf-upload] Save failed for ${fileName}:`, e);
    return json(500, { error: "Saving failed. Please try again." });
  }
};
