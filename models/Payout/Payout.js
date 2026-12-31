const mongoose = require("mongoose");

const payoutSchema = new mongoose.Schema(
  {
    payout_id: Number,
    date: { type: Date, default: Date.now },
    memberId: String,
    payout_type: String,
    ref_no: { type: String },
    amount: Number,
    count: Number,
    days: Number,
    status: { type: String, default: "Approved" },
    level: { type: Number }, 
    sponsored_member_id: { type: String }, 
    sponsor_id: { type: String },
    description: { type: String }
  },
  { timestamps: true, collection: "payouts" }
);

payoutSchema.index({ memberId: 1, createdAt: -1 });
payoutSchema.index({ sponsor_id: 1, createdAt: -1 });
payoutSchema.index({ ref_no: 1 });
payoutSchema.index({ payout_id: 1 });

const PayoutModel = mongoose.model("Payout", payoutSchema);
module.exports = PayoutModel;