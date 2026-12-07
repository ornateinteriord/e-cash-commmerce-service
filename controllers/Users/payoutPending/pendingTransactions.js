// @desc    Get all pending transactions and member details
// @route   GET /api/transactions/pending

const TransactionModel = require("../../../models/Transaction/Transaction");
const MemberModel = require("../../../models/Users/Member");
const { getNextPayoutReceiptNo } = require("../../../utils/receiptCounter");

// @access  Private/Admin
const getPendingTransactions = async (req, res) => {
  try {
    // Step 1: Build indexed filter (optionally narrowed to withdrawal requests via ?type=withdrawal)
    const { status } = req.params;
    const { type } = req.query || {};
    const query = { status };

    if (String(type || "").toLowerCase() === "withdrawal") {
      query.$or = [
        { transaction_type: { $regex: /withdrawal/i } },
        { description: { $regex: /withdrawal/i } },
      ];
    }

    const pendingTransactions = await TransactionModel.find(query)
      .sort({ createdAt: -1, transaction_date: -1 })
      .lean();

    if (!pendingTransactions.length) {
      return res.json({
        success: true,
        count: 0,
        data: [],
        message: `No ${status} transactions found`,
      });
    }

    // Step 2: Batch-fetch all unique member records in a single $in query (eliminates N+1)
    const uniqueMemberIds = [
      ...new Set(
        pendingTransactions
          .map((txn) => (txn.member_id ? String(txn.member_id).trim() : ""))
          .filter(Boolean)
      ),
    ];

    const members = uniqueMemberIds.length
      ? await MemberModel.find(
          {
            $or: [
              { Member_id: { $in: uniqueMemberIds } },
              { member_id: { $in: uniqueMemberIds } },
            ],
          },
          {
            Member_id: 1,
            member_id: 1,
            Name: 1,
            name: 1,
            member_code: 1,
            mobileno: 1,
            contactno: 1,
            email: 1,
            address: 1,
            city: 1,
            state: 1,
            pincode: 1,
            bank_name: 1,
            accountName: 1,
            ifsc_code: 1,
            account_number: 1,
            upi_id: 1,
            Pan_no: 1,
            pan_no: 1,
            aadharcard_no: 1,
            profile_image: 1,
            _id: 0,
          }
        ).lean()
      : [];

    const memberMap = new Map();
    for (const m of members) {
      if (m.Member_id) memberMap.set(String(m.Member_id).trim(), m);
      if (m.member_id) memberMap.set(String(m.member_id).trim(), m);
    }

    const transactionsWithMember = pendingTransactions.map((txn) => ({
      ...txn,
      memberDetails: memberMap.get(String(txn.member_id || "").trim()) || {},
    }));

    // Step 3: Send response
    res.json({
      success: true,
      count: transactionsWithMember.length,
      data: transactionsWithMember,
    });
  } catch (error) {
    console.error("Error fetching pending transactions:", error);
    res.status(500).json({
      success: false,
      error: "Internal server error",
    });
  }
};
const approveWithdrawal = async (req, res) => {
  try {
    const { transaction_id } = req.params;
    const rawRemarks = req.body && req.body.remarks !== undefined ? req.body.remarks : "";
    const trimmedRemarks = typeof rawRemarks === "string" ? rawRemarks.trim() : String(rawRemarks || "").trim();

    // Find specific pending withdrawal transaction
    const transaction = await TransactionModel.findOne({
      transaction_id: transaction_id,
      status: { $in: ['Pending', 'Processing'] }
    });

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Pending withdrawal not found"
      });
    }

    // 5% deduction temporarily disabled: pay full requested amount without deduction
    const grossAmount = parseFloat(transaction.vw_debit) || parseFloat(transaction.ew_debit) || parseFloat(transaction.gross_amount) || 0;
    transaction.deduction = "0.00";
    if (grossAmount > 0) {
      transaction.net_amount = grossAmount.toFixed(2);
    }

    // Store admin remarks (if provided) and mark payout approved
    if (trimmedRemarks) {
      transaction.remarks = trimmedRemarks;
    } else if (transaction.remarks === undefined) {
      transaction.remarks = "";
    }
    transaction.approved_at = new Date();
    if (!transaction.receipt_no) {
      transaction.receipt_no = await getNextPayoutReceiptNo();
    }

    // Update transaction status to Completed
    transaction.status = 'Completed';
    await transaction.save();

    return res.status(200).json({
      success: true,
      message: "Withdrawal approved successfully",
      data: {
        transactionId: transaction.transaction_id,
        receiptNo: transaction.receipt_no,
        memberId: transaction.member_id,
        amount: parseFloat(transaction.vw_debit) || parseFloat(transaction.ew_debit) || parseFloat(transaction.gross_amount) || 0,
        status: transaction.status,
        remarks: transaction.remarks || "",
        approvedAt: transaction.approved_at
      }
    });
  } catch (error) {
    console.error("Error in approveWithdrawal:", error);
    return res.status(500).json({
      success: false,
      message: "Server error"
    });
  }
};

const rejectWithdrawal = async (req, res) => {
  try {
    const { transaction_id } = req.params;
    const { reason } = req.body || {};

    // Find specific pending withdrawal transaction
    const transaction = await TransactionModel.findOne({
      transaction_id: transaction_id,
      status: { $in: ['Pending', 'Processing'] }
    });

    if (!transaction) {
      return res.status(404).json({
        success: false,
        message: "Pending withdrawal not found"
      });
    }

    transaction.status = 'Rejected';
    if (reason) {
      transaction.description = `Withdrawal Request Rejected: ${reason}`;
    }
    await transaction.save();

    // Refund the debited amount back to member's wallet_balance or vendor_wallet
    const refundAmount = parseFloat(transaction.vw_debit) || parseFloat(transaction.ew_debit) || parseFloat(transaction.gross_amount) || 0;
    if (refundAmount > 0) {
      if (transaction.transaction_type === "Vendor Withdrawal" || parseFloat(transaction.vw_debit) > 0) {
        await MemberModel.findOneAndUpdate(
          { $or: [{ Member_id: transaction.member_id }, { member_id: transaction.member_id }] },
          { $inc: { vendor_wallet: refundAmount } }
        );
      } else if (transaction.transaction_type === "Earning Withdrawal") {
        await MemberModel.findOneAndUpdate(
          { $or: [{ Member_id: transaction.member_id }, { member_id: transaction.member_id }] },
          { $inc: { earning_wallet: refundAmount } }
        );
      } else {
        await MemberModel.findOneAndUpdate(
          { $or: [{ Member_id: transaction.member_id }, { member_id: transaction.member_id }] },
          { $inc: { wallet_balance: refundAmount } }
        );
      }
    }

    return res.status(200).json({
      success: true,
      message: "Withdrawal rejected and amount refunded successfully",
      data: {
        transactionId: transaction.transaction_id,
        memberId: transaction.member_id,
        refundedAmount: refundAmount,
        status: transaction.status
      }
    });
  } catch (error) {
    console.error("Error in rejectWithdrawal:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message
    });
  }
};

module.exports = {
  getPendingTransactions,
  approveWithdrawal,
  rejectWithdrawal
};
