"use strict";

// These guards live only for the lifetime of an intake. Object spread carries
// the symbol through preflight, but neither JSON nor task snapshots persist it.
const submission = Symbol("submitted-draft");
const edits = new WeakMap();

function noteDraftEdit(session) {
  edits.set(session, (edits.get(session) || 0) + 1);
}

function captureSubmittedDraft(session, body, text = body?.text) {
  if (!session || !body || typeof body !== "object" || Array.isArray(body) || body[submission]) return;
  const files = session.draftAttachments || [];
  // Resolve the implicit selection before asynchronous model/image checks.
  body.attachments = Array.isArray(body.attachments) ? body.attachments.slice() : files.map(file => file.id);
  body[submission] = { owner: session.id, text, edit: edits.get(session), files: new Set(files) };
}

function consumeSubmittedDraft(session, body, sent) {
  const captured = body[submission];
  if (captured && captured.owner !== session.id) return;
  // A recall can deliberately reselect the very same id during an in-flight
  // steer. Only consume entries that were present in the original draft.
  if (sent.size && session.draftAttachments?.length) {
    session.draftAttachments = session.draftAttachments.filter(file =>
      !sent.has(file.id) || (captured && !captured.files.has(file)));
  }
  const text = captured ? captured.text : body.text;
  if (typeof text === "string" && session.draft && session.draft.trim() === text.trim()
    && (!captured || edits.get(session) === captured.edit)) {
    session.draft = "";
  }
}

module.exports = { captureSubmittedDraft, consumeSubmittedDraft, noteDraftEdit };
