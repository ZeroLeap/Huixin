"use strict";

class CallLedger {
  constructor(limits) {
    this.limits = limits || {};
    this.intents = [];
    this.consecutiveFailures = 0;
    this.mutatingUnknown = false;
  }

  total() {
    return this.intents.length;
  }

  countEngine(engine) {
    return this.intents.filter((i) => i.engine === engine).length;
  }

  snapshot() {
    return {
      intents: this.intents.slice(),
      consecutiveFailures: this.consecutiveFailures,
      mutatingUnknown: this.mutatingUnknown,
      total: this.total(),
    };
  }

  static deriveMutatingUnknown(intents, flagged) {
    const fromIntents = (intents || []).some((i) => {
      if (!i || !i.mutating) return false;
      if (i.status === "intended" || i.status === "PENDING_VERIFY" || i.status === "UNKNOWN") return true;
      if (!i.completedAt) return true;
      return false;
    });
    return fromIntents || Boolean(flagged);
  }

  static fromSnapshot(limits, snap) {
    const ledger = new CallLedger(limits);
    if (snap) {
      ledger.intents = Array.isArray(snap.intents) ? snap.intents.slice() : [];
      ledger.consecutiveFailures = snap.consecutiveFailures || 0;
      ledger.mutatingUnknown = CallLedger.deriveMutatingUnknown(ledger.intents, snap.mutatingUnknown);
    }
    return ledger;
  }

  _refuse(reason) {
    const err = new Error(reason);
    err.code = "LEDGER_REFUSED";
    throw err;
  }

  intend({ engine, op, mutating, label }) {
    if (this.total() >= (this.limits.maxTotalModelTurns || 16)) {
      this._refuse("model turn cap reached");
    }
    if (engine && this.countEngine(engine) >= (this.limits.maxModelTurnsPerEngine || 7)) {
      this._refuse(`engine turn cap reached: ${engine}`);
    }
    if (this.consecutiveFailures >= (this.limits.stopOnConsecutiveFailures || 3)) {
      this._refuse("consecutive failure stop");
    }
    this.mutatingUnknown = CallLedger.deriveMutatingUnknown(this.intents, this.mutatingUnknown);
    if (mutating && this.mutatingUnknown) {
      this._refuse("refusing mutating request while a previous write/interrupt is unconfirmed");
    }
    const intent = {
      n: this.intents.length + 1,
      ts: new Date().toISOString(),
      engine,
      op,
      mutating: Boolean(mutating),
      label: label || op,
      status: "intended",
    };
    this.intents.push(intent);
    return intent;
  }

  complete(intent, { status, note } = {}) {
    if (!intent) return;
    intent.status = status || "UNKNOWN";
    intent.completedAt = new Date().toISOString();
    if (note) intent.note = note;
    const failed = status === "FAIL" || status === "BLOCKED";
    if (failed) this.consecutiveFailures += 1;
    else if (status === "PASS") this.consecutiveFailures = 0;
    this.mutatingUnknown = CallLedger.deriveMutatingUnknown(this.intents, false);
  }
}

module.exports = { CallLedger };
