const mongoose = require("mongoose");

const WalletAllocationSchema = new mongoose.Schema(
  {
    wallet_key: { type: String, required: true },
    wallet_label: { type: String, required: true },
    debit_field: { type: String, required: true },
    amount: { type: Number, required: true, min: 0 },
    previous_balance: { type: Number, default: 0 },
    new_balance: { type: Number, default: 0 },
    split_transaction_id: { type: String, default: null },
  },
  { _id: false }
);

const CombinedPayoutSchema = new mongoose.Schema(
  {
    batch_payout_id: { type: String, required: true, unique: true, index: true },
    member_id: { type: String, required: true, index: true },
    member_code: { type: String, default: "" },
    member_name: { type: String, default: "" },
    wallet_allocations: { type: [WalletAllocationSchema], required: true },
    total_amount: { type: Number, required: true, min: 0 },
    deduction: { type: Number, default: 0, min: 0 },
    net_amount: { type: Number, required: true, min: 0 },
    payment_mode: {
      type: String,
      enum: ["Manual", "Bank Transfer", "UPI", "Cashfree"],
      default: "Manual",
    },
    remarks: { type: String, default: "" },
    status: {
      type: String,
      enum: ["Pending", "Processing", "Completed", "Failed", "Cancelled"],
      default: "Pending",
      index: true,
    },
    created_by: { type: String, default: "ADMIN" },
    processed_by: { type: String, default: null },
    processed_at: { type: Date, default: null },
    split_transaction_ids: { type: [String], default: [] },
  },
  { timestamps: true, collection: "combined_payouts" }
);

CombinedPayoutSchema.index({ status: 1, createdAt: -1 });
CombinedPayoutSchema.index({ member_id: 1, createdAt: -1 });

const CombinedPayoutModel =
  mongoose.models.combined_payouts || mongoose.model("combined_payouts", CombinedPayoutSchema);

module.exports = CombinedPayoutModel;
