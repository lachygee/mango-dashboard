// Condenses a job's notes (usually a long agency email pasted in when a quote
// request or pending job was converted into a one-off job) into a few short
// lines for the schedule card. Nothing is saved here: the dashboard stores the
// result on the schedule entry itself.
//
// POST JSON, with "Authorization: Bearer <Firebase ID token>":
//   { name, address, notes }
// Returns { ok: true, summary }

const { Anthropic, MODEL, json, verifyUser, describeAiError } = require("../lib/shared");

const MAX_NOTES_CHARS = 20000;
const AI_TIMEOUT_MS = 20000;

const SYSTEM_PROMPT = `You condense job notes for the schedule cards of Mango Lawn Solutions, a lawn and garden maintenance business in Perth, WA. The crew reads these cards on their phones.

Rewrite the notes as at most 4 very short lines, keeping only what the crew needs:
- the work to do (e.g. "Mow, edge & blow front and back")
- contact name and phone number
- access details (keys, lockbox code, gate code, tenant, dogs)
- deadline or required date, if any

Rules: plain text only, one line per item, no bullets, no headings, no greetings, sign-offs, disclaimers or email boilerplate. Never invent details that are not in the notes. Keep phone numbers, codes and dates exactly as written. Leave out an item if the notes don't mention it. If the notes are already short, return them almost unchanged.`;

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Method not allowed" });

  const user = await verifyUser(event);
  if (!user) return json(401, { error: "Please sign in again, then retry." });

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return json(400, { error: "Invalid request." });
  }
  let notes = typeof body.notes === "string" ? body.notes.trim() : "";
  if (!notes) return json(400, { error: "No notes to summarise." });
  if (notes.length > MAX_NOTES_CHARS) notes = notes.slice(0, MAX_NOTES_CHARS) + "\n[notes shortened]";

  try {
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: AI_TIMEOUT_MS, maxRetries: 1 });
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 300,
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      system: SYSTEM_PROMPT,
      messages: [{
        role: "user",
        content:
          `Job: ${String(body.name || "").slice(0, 200) || "(no name)"}\n` +
          `Address: ${String(body.address || "").slice(0, 300) || "(none)"}\n\n` +
          `<notes>\n${notes}\n</notes>`,
      }],
    });
    if (response.stop_reason === "refusal") return json(502, { error: "Could not summarise these notes." });
    const summary = response.content
      .filter(b => b.type === "text")
      .map(b => b.text)
      .join("")
      .split("\n").map(l => l.replace(/^[-•*\s]+/, "").trim()).filter(Boolean)
      .slice(0, 5)
      .join("\n");
    if (!summary) return json(502, { error: "Empty summary." });
    return json(200, { ok: true, summary });
  } catch (e) {
    console.error(`[summarize-job] failed: ${describeAiError(e)}`);
    return json(502, { error: "Could not summarise right now." });
  }
};
