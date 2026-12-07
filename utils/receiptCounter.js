const mongoose = require("mongoose");

const CounterSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    seq: { type: Number, default: 100100 },
  },
  { collection: "counters" }
);

const CounterModel = mongoose.models.counters || mongoose.model("counters", CounterSchema);

/**
 * Generates an atomic sequential payout receipt number starting at 100101 (100101, 100102, ...).
 */
async function getNextPayoutReceiptNo() {
  const updated = await CounterModel.findOneAndUpdate(
    { _id: "payout_receipt_no" },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );

  if (updated.seq < 100101) {
    const initialized = await CounterModel.findOneAndUpdate(
      { _id: "payout_receipt_no", seq: { $lt: 100101 } },
      { $set: { seq: 100101 } },
      { new: true }
    );
    if (initialized) {
      return String(initialized.seq);
    }
    // Concurrent call already bumped past 100101; increment once more for a unique value
    const retry = await CounterModel.findOneAndUpdate(
      { _id: "payout_receipt_no" },
      { $inc: { seq: 1 } },
      { new: true }
    );
    return String(retry.seq);
  }

  return String(updated.seq);
}

module.exports = { getNextPayoutReceiptNo };
