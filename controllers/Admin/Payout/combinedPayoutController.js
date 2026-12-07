const MemberModel = require("../../../models/Users/Member");
const TransactionModel = require("../../../models/Transaction/Transaction");
const CombinedPayoutModel = require("../../../models/Payout/CombinedPayout");
const { getNextPayoutReceiptNo } = require("../../../utils/receiptCounter");
const {
  DEDUCTION_RATE,
  WALLET_REGISTRY,
  roundMoney,
  classifyWithdrawalWallet,
  extractWithdrawalGross,
} = require("./walletRegistry");

/**
 * Processes a Combined Multi-Wallet Payout from pending withdrawal requests:
 * - Merges 2, 3, 4+ pending withdrawal requests into 1 combined batch
 * - Auto-applies 5% deduction (or keeps existing tx deduction)
 * - Marks each individual withdrawal transaction Completed & linked to batch_payout_id
 */
const createCombinedPayout = async (req, res) => {
  try {
    const {
      member_id,
      source_transaction_ids,
      payment_mode = "Manual",
      remarks = "",
      process_immediately = true,
    } = req.body;

    if (!member_id) {
      return res.status(400).json({ success: false, message: "member_id is required." });
    }
    if (!Array.isArray(source_transaction_ids) || source_transaction_ids.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Select at least one pending withdrawal request to merge.",
      });
    }

    const member = await MemberModel.findOne({
      $or: [
        { Member_id: member_id },
        { member_id: member_id },
        { member_code: member_id },
      ],
    }).lean();

    if (!member) {
      return res.status(404).json({ success: false, message: `Vendor not found: ${member_id}` });
    }

    const uniqueTxIds = [...new Set(source_transaction_ids.map((id) => String(id).trim()).filter(Boolean))];
    const pendingTxs = await TransactionModel.find({
      transaction_id: { $in: uniqueTxIds },
      member_id: member.Member_id,
      status: { $in: ["Pending", "Processing"] },
    });

    if (pendingTxs.length !== uniqueTxIds.length) {
      return res.status(400).json({
        success: false,
        message: "One or more selected withdrawal requests are no longer pending.",
      });
    }

    let totalGross = 0;
    let totalDeduction = 0;
    const allocations = [];
    const splitTransactionIds = [];

    for (const tx of pendingTxs) {
      const reg = classifyWithdrawalWallet(tx);
      const gross = extractWithdrawalGross(tx);
      if (gross <= 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid withdrawal amount on request ${tx.transaction_id}.`,
        });
      }

      // 5% deduction temporarily disabled (ignore stored deduction on pending requests too)
      // const existingDed = roundMoney(tx.deduction);
      // const txDeduction = existingDed > 0 ? existingDed : roundMoney(gross * DEDUCTION_RATE);
      const txDeduction = roundMoney(gross * DEDUCTION_RATE);

      totalGross = roundMoney(totalGross + gross);
      totalDeduction = roundMoney(totalDeduction + txDeduction);
      splitTransactionIds.push(tx.transaction_id);

      allocations.push({
        wallet_key: reg.key,
        wallet_label: reg.label,
        debit_field: reg.debitField,
        amount: gross,
        previous_balance: roundMoney(tx.previous_balance),
        new_balance: roundMoney(tx.balance),
        split_transaction_id: tx.transaction_id,
      });
    }

    const netAmount = roundMoney(totalGross - totalDeduction);
    const batchId = `CMB-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
    const adminId = String(req.user?.id || req.user?.memberId || "ADMIN");

    const batchDoc = await CombinedPayoutModel.create({
      batch_payout_id: batchId,
      member_id: member.Member_id,
      member_code: member.member_code || "",
      member_name: member.Name || member.name || "",
      wallet_allocations: allocations,
      total_amount: totalGross,
      deduction: totalDeduction,
      net_amount: netAmount,
      payment_mode,
      remarks,
      status: process_immediately ? "Completed" : "Pending",
      created_by: adminId,
      processed_by: process_immediately ? adminId : null,
      processed_at: process_immediately ? new Date() : null,
      split_transaction_ids: splitTransactionIds,
    });

    if (process_immediately) {
      await Promise.all(
        pendingTxs.map(async (tx) => {
          const gross = extractWithdrawalGross(tx);
          // const existingDed = roundMoney(tx.deduction);
          // const txDed = existingDed > 0 ? existingDed : roundMoney(gross * DEDUCTION_RATE);
          const txDed = roundMoney(gross * DEDUCTION_RATE);
          const txNet = roundMoney(gross - txDed);
          const receiptNo = tx.receipt_no || (await getNextPayoutReceiptNo());

          return TransactionModel.updateOne(
            { _id: tx._id, status: { $in: ["Pending", "Processing"] } },
            {
              $set: {
                status: "Completed",
                reference_no: batchId,
                receipt_no: receiptNo,
                deduction: txDed.toFixed(2),
                net_amount: txNet.toFixed(2),
                description: `${tx.description || "Withdrawal"} [Combined Batch: ${batchId}]`,
                remarks: String(remarks || "").trim(),
                approved_at: new Date(),
              },
            }
          );
        })
      );
    }

    return res.status(200).json({
      success: true,
      message: process_immediately
        ? `Combined payout (${batchId}) processed across ${pendingTxs.length} wallet requests.`
        : `Combined payout batch (${batchId}) created as Pending.`,
      data: {
        batch: batchDoc,
        split_transactions: pendingTxs,
      },
    });
  } catch (error) {
    console.error("Error creating combined payout:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to process combined payout.",
      error: error.message,
    });
  }
};

/**
 * POST /admin/payouts/combined/:batchId/process
 * Processes a Pending combined payout batch and marks all linked withdrawal requests Completed.
 */
const processCombinedPayout = async (req, res) => {
  try {
    const { batchId } = req.params;
    const adminId = String(req.user?.id || req.user?.memberId || "ADMIN");

    const claimedBatch = await CombinedPayoutModel.findOneAndUpdate(
      { batch_payout_id: batchId, status: "Pending" },
      { $set: { status: "Processing" } },
      { new: true }
    );

    if (!claimedBatch) {
      const existing = await CombinedPayoutModel.findOne({ batch_payout_id: batchId }).lean();
      if (!existing) {
        return res.status(404).json({ success: false, message: "Combined payout batch not found." });
      }
      return res.status(400).json({
        success: false,
        message: `Combined payout is already ${existing.status}.`,
      });
    }

    const txIds = claimedBatch.split_transaction_ids || [];
    const pendingTxs = await TransactionModel.find({
      transaction_id: { $in: txIds },
      status: { $in: ["Pending", "Processing"] },
    });

    await Promise.all(
      pendingTxs.map(async (tx) => {
        const gross = extractWithdrawalGross(tx);
        // const existingDed = roundMoney(tx.deduction);
        // const txDed = existingDed > 0 ? existingDed : roundMoney(gross * DEDUCTION_RATE);
        const txDed = roundMoney(gross * DEDUCTION_RATE);
        const txNet = roundMoney(gross - txDed);
        const receiptNo = tx.receipt_no || (await getNextPayoutReceiptNo());

        return TransactionModel.updateOne(
          { _id: tx._id },
          {
            $set: {
              status: "Completed",
              reference_no: batchId,
              receipt_no: receiptNo,
              deduction: txDed.toFixed(2),
              net_amount: txNet.toFixed(2),
              description: `${tx.description || "Withdrawal"} [Combined Batch: ${batchId}]`,
              remarks: String(req.body?.remarks ?? claimedBatch.remarks ?? "").trim(),
              approved_at: new Date(),
            },
          }
        );
      })
    );

    const completedBatch = await CombinedPayoutModel.findOneAndUpdate(
      { batch_payout_id: batchId },
      {
        $set: {
          status: "Completed",
          processed_by: adminId,
          processed_at: new Date(),
        },
      },
      { new: true }
    ).lean();

    return res.status(200).json({
      success: true,
      message: `Combined payout (${batchId}) processed across ${pendingTxs.length} wallet requests.`,
      data: { batch: completedBatch },
    });
  } catch (error) {
    console.error("Error processing combined payout:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to process combined payout.",
      error: error.message,
    });
  }
};

/**
 * GET /admin/payouts/combined
 */
const getCombinedPayouts = async (req, res) => {
  try {
    const { status, member_id } = req.query;
    const query = {};
    if (status && status !== "All") query.status = status;
    if (member_id) query.member_id = member_id;

    const batches = await CombinedPayoutModel.find(query).sort({ createdAt: -1 }).lean();
    return res.status(200).json({
      success: true,
      data: batches,
      wallets: Object.values(WALLET_REGISTRY),
    });
  } catch (error) {
    console.error("Error fetching combined payouts:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to fetch combined payouts.",
      error: error.message,
    });
  }
};

module.exports = {
  createCombinedPayout,
  processCombinedPayout,
  getCombinedPayouts,
};
