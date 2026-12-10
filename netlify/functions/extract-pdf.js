// Reads a work order / quote request PDF uploaded on the dashboard and returns
// the extracted fields plus a work_order / quote_request suggestion. Nothing is
// saved here: the dashboard shows the result for review, then calls
// save-pdf-upload. Uses the same prompt and parser as inbound-email.
//
// POST JSON, with "Authorization: Bearer <Firebase ID token>":
//   { fileName, mode: "pdf",  data: "<base64 PDF>" }          PDFs under ~4 MB
//   { fileName, mode: "text", text: "...", pageCount, truncated } bigger PDFs, text pulled out in the browser
//
// Netlify caps request bodies at about 6 MB, which is why big PDFs come as text.

const {
  Anthropic, json, verifyUser, safeFileName, extractFields, describeAiError,
} = require("../lib/shared");

const MAX_PDF_BYTES = 4.5 * 1024 * 1024;   // a little over the browser's 4 MB cut-off
const MAX_TEXT_CHARS = 1000000;
const MIN_TEXT_CHARS = 40;
// Netlify gives synchronous functions 60s; leave room to answer after a slow AI call.
const AI_TIMEOUT_MS = 45000;

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  const user = await verifyUser(event);
  if (!user) return json(401, { error: "Please sign in again, then retry." });

  let body;
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64").toString("utf8") : event.body || "";
    body = JSON.parse(raw);
    if (!body || typeof body !== "object") throw new Error("not an object");
  } catch {
    return json(400, { error: "The upload could not be read. Please try again." });
  }

  const fileName = safeFileName(body.fileName, "upload.pdf");
  const pdfs = [];
  const pdfTexts = [];

  if (body.mode === "pdf") {
    const bytes = typeof body.data === "string" ? Buffer.from(body.data, "base64") : null;
    if (!bytes || !bytes.length) return json(400, { error: "The PDF was empty." });
    if (bytes.length > MAX_PDF_BYTES) return json(413, { error: "That PDF is too large to send whole." });
    if (bytes.subarray(0, 1024).indexOf("%PDF-") === -1) return json(400, { error: "That file is not a PDF." });
    pdfs.push({ name: fileName, bytes });
  } else if (body.mode === "text") {
    let text = typeof body.text === "string" ? body.text : "";
    if (text.replace(/\s+/g, "").length < MIN_TEXT_CHARS) {
      return json(422, { error: "No readable text was found in this PDF. It looks like a scanned image, and it is too large to send whole." });
    }
    let truncated = !!body.truncated;
    if (text.length > MAX_TEXT_CHARS) { text = text.slice(0, MAX_TEXT_CHARS); truncated = true; }
    if (truncated) text += "\n[document shortened, only the first part was read]";
    pdfTexts.push({ name: fileName, text });
  } else {
    return json(400, { error: "Unknown upload type." });
  }

  try {
    const extracted = await extractFields({
      subject: `Uploaded PDF: ${fileName}`,
      fromAddress: "(none, uploaded directly by Mango Lawn Solutions staff)",
      bodyText: "(No email. A staff member uploaded the attached PDF directly. Read the PDF for all details.)",
      pdfs,
      pdfTexts,
      timeoutMs: AI_TIMEOUT_MS,
    });
    console.log(
      `[extract-pdf] ${fileName} (${body.mode}) by ${user.email || user.uid}: ` +
      `type=${extracted.emailType}/${extracted.emailTypeConfidence}`
    );
    return json(200, {
      ok: true,
      fileName,
      mode: body.mode,
      fields: extracted,
      // The dashboard offers two places; "other" (no job found) suggests To Quote.
      suggestion: extracted.emailType === "work_order" ? "work_order" : "quote_request",
      emailType: extracted.emailType,
      confidence: extracted.emailTypeConfidence,
    });
  } catch (e) {
    const detail = describeAiError(e);
    console.error(`[extract-pdf] ${fileName} (${body.mode}) failed: ${detail}`);
    if (e instanceof Anthropic.BadRequestError) {
      return json(422, { error: "This PDF could not be read. It may be password protected or damaged.", detail });
    }
    if (e instanceof Anthropic.APIConnectionTimeoutError) {
      return json(504, { error: "Reading the PDF took too long. Please try again.", detail });
    }
    if (e instanceof Anthropic.RateLimitError) {
      return json(503, { error: "The reader is busy right now. Please try again in a minute.", detail });
    }
    return json(502, { error: "The PDF could not be read right now. Please try again.", detail });
  }
};
