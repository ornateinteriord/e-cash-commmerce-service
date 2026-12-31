const mongoose = require("mongoose");
const TransactionModel = require("../../models/Transaction/Transaction");
const MemberModel = require("../../models/Users/Member");
const { sanitizeTxList } = require("../../utils/sanitizeTransactions");

const getTransactionDetails = async (req, res) => {
  try {
    const loggedInMemberId = req.user.memberId;
    const userRole = req.user.role;
    const { status, type } = req.query;

    let query = {};
    if (loggedInMemberId) {
      const numericPart = parseInt(loggedInMemberId.replace('BMS', ''), 10);
      const pad5 = String(numericPart).padStart(5, '0');
      const pad6 = String(numericPart).padStart(6, '0');
      const possibleIds = [loggedInMemberId, loggedInMemberId.replace('BMS', ''), `BMS${pad5}`, `BMS${pad6}`, pad5, pad6, `BMS${numericPart}`];
      
      if (userRole === "ADMIN") {
        query = { member_id: { $in: possibleIds } };
      } else if (userRole === "USER") {
        query = { member_id: { $in: possibleIds } };
      }
    }
    if (status && status !== "all") {
      query.status = status;
    }

    if (type && type !== "all") {
      if (type.toLowerCase() === "withdrawal") {
        query.$or = [
          { transaction_type: { $regex: /withdrawal/i } },
          { description: { $regex: /withdrawal/i } }
        ];
      } else if (type.toLowerCase() === "credits" || type.toLowerCase() === "credit") {
        query.$and = [
          {
            $or: [
              { ew_credit: { $nin: ["0", "0.00", 0, null, ""] } },
              { ew_debit: { $nin: ["0", "0.00", 0, null, ""] } },
              { vw_credit: { $nin: ["0", "0.00", 0, null, ""] } },
              { vw_debit: { $nin: ["0", "0.00", 0, null, ""] } },
              { pw_credit: { $nin: ["0", "0.00", 0, null, ""] } },
              {
                transaction_type: {
                  $regex: /credit|deposit|load|withdraw|activat|package|daily|incentive|single|level|referral|direct|p2p|transfer|commission|benefit|roi/i
                }
              },
              {
                description: {
                  $regex: /credit|deposit|load|withdraw|activat|package|daily|incentive|single|level|referral|direct|p2p|transfer|commission|benefit|roi/i
                }
              }
            ]
          },
          { transaction_type: { $not: /^loan/i } }
        ];
      } else if (type.toLowerCase() === "topup" || type.toLowerCase() === "retopup" || type.toLowerCase() === "re-topup") {
        query.$or = [
          { tw_credit: { $nin: ["0", "0.00", 0, null, ""] } },
          { tw_debit: { $nin: ["0", "0.00", 0, null, ""] } },
          { transaction_type: { $regex: /top\s*up|re-?\s*top\s*up|re-?\s*invest/i } },
          { description: { $regex: /top\s*up|re-?\s*top\s*up|re-?\s*invest|50%\s*re-?topup/i } }
        ];
      } else if (type.toLowerCase() === "referral") {
        query.transaction_type = { $regex: /referral/i };
      } else if (type.toLowerCase() === "level_benefits") {
        query.$and = [
          { transaction_type: { $regex: /level income|vendor benefits|level bonus|level benefit/i } },
          { transaction_type: { $not: /referral|roi|vendor level benefit/i } }
        ];
      } else if (type.toLowerCase() === "level_daily_roi") {
        query.$or = [
          { transaction_type: { $in: ["Level Daily ROI", "ROI Level Benefit"] } },
          { transaction_type: { $regex: /vendor level benefit/i } },
          { description: { $regex: /level daily roi|vendor level benefit/i } },
          { benefit_type: { $in: ["Level ROI", "Vendor Level Benefits"] } }
        ];
      } else if (type.toLowerCase() === "product_level") {
        query.$and = [
          {
            $or: [
              { transaction_type: { $regex: /product level|order margin/i } },
              { description: { $regex: /product level|order margin/i } },
              { pw_credit: { $nin: ["0", "0.00", 0, null, ""] } }
            ]
          },
          { transaction_type: { $not: /withdrawal/i } },
          { description: { $not: /withdrawal/i } }
        ];
      } else {
        query.account_type = type;
      }
    }

    // Check if today is Saturday
    const today = new Date();
    const dayOfWeek = true; 
    const isSaturday = true;
    
    // Check if user already made a repayment today
    const todayStart = new Date(today);
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date(today);
    todayEnd.setHours(23, 59, 59, 999);

    const pageNum = Math.max(1, parseInt(req.query.page, 10) || 0);
    const limitNum = Math.max(0, parseInt(req.query.limit, 10) || 0);
    const usePagination = pageNum > 0 && limitNum > 0;

    let txQuery = TransactionModel.find(query)
      .select("-__v -repayment_context -payment_details -webhook_processed -webhook_processed_at -updatedAt -is_loan_repayment -repayment_status -last_repayment_date")
      .lean();
    if (usePagination) {
      txQuery = txQuery.sort({ createdAt: -1 }).skip((pageNum - 1) * limitNum).limit(limitNum);
    }

    const [transactions, existingRepaymentToday, totalCount] = await Promise.all([
      txQuery,
      TransactionModel.findOne({
        member_id: loggedInMemberId,
        transaction_type: 'Loan Repayment',
        createdAt: {
          $gte: todayStart,
          $lte: todayEnd
        }
      }).select("_id").lean(),
      usePagination ? TransactionModel.countDocuments(query) : Promise.resolve(0)
    ]);

    if (!transactions.length) {
      return res.status(200).json({ 
        success: true, 
        message: `No ${status && status !== 'all' ? status + ' ' : ''}transactions found`,
        data: []
      });
    }

    // Repay is enabled only on Saturday AND if no repayment was made today
    const isRepayEnabled = isSaturday && !existingRepaymentToday;

    // Get day names for additional info
    const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const currentDayName = dayNames[dayOfWeek];
    const enabledDays = "Saturday";

    // Sort in Node.js when unpaginated to avoid MongoDB 32 MB in-memory sort limit
    if (!usePagination) {
      transactions.sort((a, b) => {
        const ca = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const cb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        if (cb !== ca) return cb - ca;
        const da = a.transaction_date ? new Date(a.transaction_date).getTime() : 0;
        const db = b.transaction_date ? new Date(b.transaction_date).getTime() : 0;
        return db - da;
      });
    }

    // Batch-enrich descriptions, vendor codes, and source vendor names
    const sanitizedTransactions = await sanitizeTxList(transactions);

    return res.status(200).json({ 
      success: true, 
      data: sanitizedTransactions,
      ...(usePagination ? {
        pagination: {
          total: totalCount,
          page: pageNum,
          limit: limitNum,
          totalPages: Math.ceil(totalCount / limitNum)
        }
      } : {}),
      filter: status || 'all',
      repayConfig: {
        isEnabled: isRepayEnabled,
        enabledDays: enabledDays,
        currentDay: currentDayName,
        message: isRepayEnabled 
          ? `Repayment is available today (${currentDayName})` 
          : `Repayment is only available on ${enabledDays}`
      },
      isRepayEnabled: isRepayEnabled,
      alreadyRepaidToday: !!existingRepaymentToday
    });
  } catch (error) {
    console.error("Error fetching transaction details:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

module.exports = getTransactionDetails;
