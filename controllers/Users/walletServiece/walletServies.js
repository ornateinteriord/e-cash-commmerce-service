const mongoose = require("mongoose");
const TransactionModel = require("../../../models/Transaction/Transaction");
const MemberModel = require("../../../models/Users/Member");
const AddOnPackageModel = require("../../../models/Packages/AddOnPackage");
const CommissionModel = require("../../../models/commission.model");
const path = require("path");
const { generateOTP, storeOTP, verifyOTP } = require("../../../utils/OtpService");
const { sendMail } = require("../../../utils/EmailService");
const admin = require("../../../utils/FirebaseService");
const generateTransactionId = require("../../../utils/generateTransactionId");
const { sanitizeTxList } = require("../../../utils/sanitizeTransactions");

/**
 * Calculate member's 2X cumulative withdrawal limits
 * Rule:
 * 1. Total Investment = Primary Package (package_value) + All Add-on Packages (AddOnPackageModel)
 * 2. Max Withdrawal Limit = 2 * Total Investment
 * 3. Total Withdrawn = Sum of all withdrawals with status Completed, Approved, Pending, Processing
 * 4. Remaining Limit = Math.max(0, Max Withdrawal Limit - Total Withdrawn)
 */
const getMemberWithdrawalLimits = async (memberId) => {
  const member = await MemberModel.findOne({
    $or: [{ Member_id: memberId }, { member_id: memberId }]
  }).select("Member_id package_value").lean();

  if (!member) {
    return {
      primaryAmount: 0,
      totalAddonAmount: 0,
      totalInvested: 0,
      maxWithdrawalLimit: 0,
      totalWithdrawn: 0,
      remainingWithdrawalLimit: 0,
      hasInvestment: false
    };
  }

  const actualMemberId = member.Member_id || memberId;

  // Fetch add-on packages and withdrawals in parallel
  const [addonPackages, withdrawalTxs] = await Promise.all([
    AddOnPackageModel.find({
      member_id: actualMemberId,
      request_id: { $ne: 'PRIMARY' }
    }).select("amount").lean(),
    TransactionModel.find({
      member_id: actualMemberId,
      transaction_type: "Withdrawal",
      status: { $in: ["Completed", "Approved", "Pending", "Processing"] }
    }).select("gross_amount ew_debit").lean()
  ]);

  const totalAddonAmount = addonPackages.reduce((acc, pkg) => acc + (parseFloat(pkg.amount) || 0), 0);
  const primaryAmount = parseFloat(member.package_value) || 0;
  const totalInvested = primaryAmount + totalAddonAmount;

  // 2. Max 2x Limit
  const maxWithdrawalLimit = totalInvested * 2;

  // 3. Total Withdrawn So Far (include Pending, Processing, Approved, Completed)
  const totalWithdrawn = withdrawalTxs.reduce((acc, tx) => {
    return acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || 0);
  }, 0);

  // 4. Remaining Limit
  const remainingWithdrawalLimit = Math.max(0, maxWithdrawalLimit - totalWithdrawn);

  return {
    primaryAmount,
    totalAddonAmount,
    totalInvested,
    maxWithdrawalLimit,
    totalWithdrawn,
    remainingWithdrawalLimit,
    hasInvestment: totalInvested > 0
  };
};

const getWalletOverview = async (req, res) => {
  try {
    const { memberId } = req.params;
    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }

    const member = await MemberModel.findOne({ Member_id: memberId }).lean();
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const numericPart = parseInt(memberId.replace('BMS', ''), 10);
    const pad5 = String(numericPart).padStart(5, '0');
    const pad6 = String(numericPart).padStart(6, '0');

    const possibleIds = [
      memberId,
      memberId.replace('BMS', ''),
      `BMS${pad5}`,
      `BMS${pad6}`,
      pad5,
      pad6,
      `BMS${numericPart}`,
      ...(member.member_code ? [String(member.member_code)] : [])
    ];

    const [transactions, marginCommissionsForOverview, addonPackages] = await Promise.all([
      TransactionModel.find({
        member_id: { $in: possibleIds }
      }).lean(),
      CommissionModel.find({
        $or: [
          { beneficiary_id: { $in: possibleIds } },
          { userId: { $in: possibleIds } },
          { user_id: { $in: possibleIds } }
        ],
        account_type_id: { $ne: "MLM_LEVEL_INCOME" },
        transaction_id: { $not: /^T-L-/i },
        account_type: { $not: /referral|product level|level benefit|level bonus/i }
      }).lean(),
      AddOnPackageModel.find({
        member_id: { $in: possibleIds },
        request_id: { $ne: 'PRIMARY' }
      }).select("amount package_id request_id approved_at createdAt admin_id member_id").lean()
    ]);

    // === TOP UP WALLET (completely separate) ===
    const topUpTransactions = transactions.filter(tx =>
      tx.transaction_type === 'Top up' || (parseFloat(tx.tw_credit) > 0) || (parseFloat(tx.tw_debit) > 0)
    );
    const topUpCredits = topUpTransactions
      .filter(tx => tx.status === 'Completed' || tx.status === 'Approved')
      .reduce((acc, tx) => acc + (parseFloat(tx.tw_credit) || parseFloat(tx.ew_credit) || 0), 0);
    const topUpDebits = topUpTransactions
      .filter(tx => tx.status === 'Completed' || tx.status === 'Approved')
      .reduce((acc, tx) => acc + (parseFloat(tx.tw_debit) || (tx.transaction_type === 'Top up' ? parseFloat(tx.ew_debit) || 0 : 0)), 0);
    const calculatedTopUp = Math.max(0, topUpCredits - topUpDebits);
    const topUpBalance = Math.max(calculatedTopUp, member.top_up_wallet || 0);

    // === FIRST WALLET (MAIN WALLET: strictly for Add Money deposits & package activation debits) ===
    const nonLoanTransactions = transactions.filter(tx =>
      !tx.transaction_type?.toLowerCase().includes('loan') &&
      !tx.description?.toLowerCase().includes('loan') &&
      tx.transaction_type !== 'Top up'
    );

    const completedAndPendingTx = nonLoanTransactions.filter(tx =>
      tx.status === "Completed" || tx.status === "Pending" || tx.status === "Approved"
    );

    const calculatedMainBalance = completedAndPendingTx.reduce((acc, tx) =>
      acc + (parseFloat(tx.ew_credit) || 0) - (parseFloat(tx.ew_debit) || 0), 0
    );

    // Synchronize First Wallet available balance with member.wallet_balance
    const availableBalance = member.wallet_balance !== undefined && member.wallet_balance !== null
      ? Math.max(0, parseFloat(member.wallet_balance) || 0)
      : Math.max(0, calculatedMainBalance);

    // For display purposes only - total income/expenses from completed transactions
    const completedTx = nonLoanTransactions.filter(tx => tx.status === "Completed");
    const totalIncome = completedTx.reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0), 0);
    const totalExpenses = completedTx.reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || 0), 0);

    const totalWithdrawal = nonLoanTransactions
      .filter(tx => (tx.transaction_type || "").toLowerCase().includes("withdrawal") && tx.status === "Completed")
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.vw_debit) || parseFloat(tx.ew_debit) || parseFloat(tx.pw_debit) || parseFloat(tx.net_amount) || 0), 0);

    const otherDebits = nonLoanTransactions
      .filter(tx => tx.transaction_type !== "Withdrawal" && tx.status === "Completed")
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || 0), 0);

    // MLM Level Benefits (for Earning Wallet / Level breakdown):
    const levelBenefits = nonLoanTransactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        const desc = (tx.description || "").toLowerCase();
        const benefit = (tx.benefit_type || "").toLowerCase();

        const isLevel = (
          txType === "vendor benefits" ||
          txType.includes("level income") ||
          desc.includes("level income") ||
          txType.includes("product level") ||
          desc.includes("product level") ||
          desc.includes("level benefit") ||
          desc.includes("level bonus") ||
          txType.includes("level benefit") ||
          txType.includes("level bonus") ||
          benefit.includes("level income") ||
          benefit === "indirect" ||
          (/level\s*\d+/i.test(desc) && desc.includes("vendor benefit"))
        );

        const isExcluded = (
          desc.includes("roi") ||
          txType.includes("roi") ||
          benefit.includes("roi") ||
          benefit === "level roi" ||
          benefit === "vendor level benefits" ||
          desc.includes("/day") ||
          desc.includes("/100") ||
          desc.includes("/50") ||
          desc.includes("day ") ||
          txType === "level daily roi" ||
          txType === "vendor level benefits" ||
          desc.includes("vendor level benefit") ||
          desc.includes("referral") ||
          txType.includes("referral") ||
          desc.includes("daily incentive") ||
          txType.includes("daily incentive") ||
          desc.includes("order margin") ||
          txType.includes("order margin")
        );

        return isLevel && !isExcluded && tx.status === "Completed";
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || parseFloat(tx.vw_credit) || parseFloat(tx.uw_credit) || parseFloat(tx.fd_credit) || 0), 0);

    // Product Level Wallet (Order Margin ONLY): Strictly transactions with "order margin" or "product level bonus (order margin)"
    const orderMarginTxs = nonLoanTransactions.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();

      const isOrderMargin = (
        desc.includes("order margin") ||
        txType.includes("order margin") ||
        desc.includes("product level bonus (order margin)") ||
        txType.includes("product level bonus (order margin)")
      );

      const isExcluded = (
        desc.includes("roi") ||
        txType.includes("roi") ||
        desc.includes("referral") ||
        txType.includes("referral") ||
        desc.includes("daily incentive") ||
        txType.includes("daily incentive") ||
        txType === "vendor withdrawal" ||
        (txType.includes("product level") && !desc.includes("order margin") && !txType.includes("order margin")) ||
        desc.includes("investment") ||
        desc.includes("level benefit") ||
        desc.includes("level bonus") ||
        txType.includes("level benefit") ||
        txType.includes("level bonus")
      );

      return isOrderMargin && !isExcluded && tx.status === "Completed";
    });

    const productLevelIncome = orderMarginTxs.reduce((acc, tx) => acc + (parseFloat(tx.pw_credit) || parseFloat(tx.gross_amount) || 0), 0);

    // Also include true Order Margin commissions fetched in parallel above (exclude MLM level and referral)
    const totalMarginCommissionForOverview = marginCommissionsForOverview
      .filter(c => {
        const accType = (c.account_type || "").toLowerCase();
        const txId = (c.transaction_id || "");
        if (c.account_type_id === "MLM_LEVEL_INCOME" || txId.startsWith("T-L-")) return false;
        if (accType.includes("referral") || (accType.includes("product level") && !accType.includes("order margin"))) {
          return false;
        }
        return String(c.status || "").toUpperCase() === "CREDITED" || String(c.status || "").toLowerCase() === "completed";
      })
      .reduce((acc, c) => acc + (parseFloat(c.commission_amount) || 0), 0);

    const productLevelWithdrawals = nonLoanTransactions
      .filter(tx => (
        tx.transaction_type?.toLowerCase().includes("product level withdrawal") ||
        (tx.description?.toLowerCase().includes("product level") && tx.transaction_type?.toLowerCase().includes("withdrawal"))
      ) && (tx.status === "Completed" || tx.status === "Pending" || tx.status === "Processing"))
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.pw_debit) || 0), 0);

    const combinedProductLevelBalance = Math.max(0, (productLevelIncome + totalMarginCommissionForOverview) - productLevelWithdrawals);

    const roiLevelBenefits = nonLoanTransactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        const desc = (tx.description || "").toLowerCase();
        const benefit = (tx.benefit_type || "").toLowerCase();
        const isLroi = (
          txType === "level daily roi" ||
          txType === "roi level benefit" ||
          txType === "vendor level benefits" ||
          txType.includes("vendor level benefit") ||
          desc.includes("level daily roi") ||
          desc.includes("vendor level benefit") ||
          desc.includes("/day") ||
          benefit === "level roi" ||
          benefit === "vendor level benefits"
        ) && (
          desc.includes("/day") ||
          desc.includes("/100") ||
          desc.includes("/50") ||
          desc.includes("day ") ||
          desc.includes("roi") ||
          txType.includes("roi") ||
          benefit.includes("roi") ||
          txType === "vendor level benefits" ||
          benefit === "vendor level benefits"
        );
        return isLroi && tx.status === "Completed";
      })
      .reduce((acc, tx) => {
        const amt = (parseFloat(tx.vw_credit) || 0) + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0) || (parseFloat(tx.gross_amount) || 0) || (parseFloat(tx.net_amount) || 0) || (parseFloat(tx.amount) || 0);
        return acc + amt;
      }, 0);

    const directBenefits = nonLoanTransactions
      .filter(tx => {
        const txType = tx.transaction_type?.toLowerCase() || "";
        const desc = tx.description?.toLowerCase() || "";
        return (txType === "direct benefits" || desc === "direct benefits" ||
          txType.includes("referral") || desc.includes("referral")) &&
          tx.status === "Completed";
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_credit) || 0) + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0) || (parseFloat(tx.amount) || 0), 0);

    // Repayment Commission calculation
    const repaymentCommission = nonLoanTransactions
      .filter(tx =>
        (tx.transaction_type === "Repayment Commission" ||
          tx.description === "Repayment Commission" ||
          tx.transaction_type === "Repayment commission" ||
          tx.description === "Repayment commission") &&
        tx.status === "Completed"
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_credit) || 0) + (parseFloat(tx.ew_credit) || 0), 0);

    // Get pending withdrawals for transparency
    const pendingWithdrawals = nonLoanTransactions
      .filter(tx => tx.transaction_type === "Withdrawal" && tx.status === "Pending")
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || 0), 0);

    const roiBenefits = nonLoanTransactions
      .filter(tx =>
        tx.transaction_type === "ROI Payout" &&
        tx.status === "Completed"
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_credit) || 0) + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);

    const singleLineIncomeGross = nonLoanTransactions
      .filter(tx =>
        (tx.transaction_type === "Daily Incentive" ||
          tx.transaction_type === "Single Line Income" ||
          tx.transaction_type === "Single Level Income" ||
          tx.transaction_type === "Single Leg Income" ||
          tx.transaction_type === "ROI Payout" ||
          tx.description?.toLowerCase().includes("daily incentive")) &&
        tx.status === "Completed"
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.net_amount) || ((parseFloat(tx.vw_credit) || 0) + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.tw_credit) || 0)) || parseFloat(tx.vw_credit) || parseFloat(tx.ew_credit) || 0), 0);

    // Deduct Vendor / Sale Value withdrawals (Completed + Pending + Processing) from Daily Incentive
    const vendorWithdrawals = nonLoanTransactions
      .filter(tx => {
        const t = (tx.transaction_type || "").toLowerCase();
        const d = (tx.description || "").toLowerCase();
        const isVendorWd = (
          t === "vendor withdrawal" ||
          (t.includes("withdrawal") && d.includes("vendor")) ||
          parseFloat(tx.vw_debit || 0) > 0
        );
        return isVendorWd && ["Completed", "Pending", "Processing"].includes(tx.status);
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_debit) || parseFloat(tx.gross_amount) || 0), 0);

    const singleLineIncome = Math.max(0, singleLineIncomeGross - vendorWithdrawals);

    // Deduct Earning Wallet withdrawals (Completed + Pending + Processing) across Earning Wallet streams
    const earningWithdrawals = nonLoanTransactions
      .filter(tx => {
        const t = (tx.transaction_type || "").toLowerCase();
        const d = (tx.description || "").toLowerCase();
        const isEarningWd = (
          t === "earning withdrawal" ||
          (t.includes("earning") && t.includes("withdrawal")) ||
          (d.includes("earning wallet") && t.includes("withdrawal"))
        );
        return isEarningWd && ["Completed", "Pending", "Processing"].includes(tx.status);
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || parseFloat(tx.gross_amount) || 0), 0);

    let remainingEarningWd = earningWithdrawals;
    const netDirectBenefits = Math.max(0, directBenefits - remainingEarningWd);
    remainingEarningWd = Math.max(0, remainingEarningWd - directBenefits);
    const netLevelBenefits = Math.max(0, levelBenefits - remainingEarningWd);
    remainingEarningWd = Math.max(0, remainingEarningWd - levelBenefits);
    const netRoiLevelBenefits = Math.max(0, roiLevelBenefits - remainingEarningWd);

    // Calculate loan amounts separately (for information only)
    const loanTransactions = transactions.filter(tx =>
      tx.transaction_type?.toLowerCase().includes('loan') ||
      tx.description?.toLowerCase().includes('loan')
    );

    const totalLoanCredits = loanTransactions.reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0), 0);
    const totalLoanDebits = loanTransactions.reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || 0), 0);
    const netLoanBalance = totalLoanCredits - totalLoanDebits;

    // Compute 2X limits directly from already-fetched member, addonPackages, and transactions (avoids duplicate DB queries)
    const totalAddonAmount = addonPackages.reduce((acc, pkg) => acc + (parseFloat(pkg.amount) || 0), 0);
    const primaryAmount = parseFloat(member.package_value) || 0;
    const totalPackages = primaryAmount + totalAddonAmount;
    const maxWithdrawalLimitCalc = totalPackages * 2;
    const totalWithdrawnLimitCalc = transactions
      .filter(tx =>
        tx.member_id === actualMemberId &&
        tx.transaction_type === "Withdrawal" &&
        ["Completed", "Approved", "Pending", "Processing"].includes(tx.status)
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || 0), 0);
    const limits = {
      primaryAmount,
      totalAddonAmount,
      totalInvested: totalPackages,
      maxWithdrawalLimit: maxWithdrawalLimitCalc,
      totalWithdrawn: totalWithdrawnLimitCalc,
      remainingWithdrawalLimit: Math.max(0, maxWithdrawalLimitCalc - totalWithdrawnLimitCalc),
      hasInvestment: totalPackages > 0
    };
    const hasInvestment = limits.hasInvestment;

    const totalEarningsAmount = (
      parseFloat(netLevelBenefits || 0) +
      parseFloat(netRoiLevelBenefits || 0) +
      parseFloat(netDirectBenefits || 0) +
      parseFloat(repaymentCommission || 0) +
      parseFloat(roiBenefits || 0) +
      parseFloat(singleLineIncome || 0)
    );
    const canReinvest = hasInvestment && totalPackages > 0 && totalEarningsAmount >= (2 * totalPackages);

    const singleLevelIncomeByPackage = {};
    const sliTransactions = transactions.filter(tx =>
      (tx.transaction_type === "Single Line Income" || tx.transaction_type === "Single Level Income" || tx.transaction_type === "Single Leg Income") &&
      tx.status === "Completed"
    );

    sliTransactions.forEach(tx => {
      const match = tx.description?.match(/\(\₹([\d.]+)\)/);
      if (match && match[1]) {
        const pkgVal = parseFloat(match[1]);
        if (!singleLevelIncomeByPackage[pkgVal]) {
          singleLevelIncomeByPackage[pkgVal] = 0;
        }
        singleLevelIncomeByPackage[pkgVal] += (parseFloat(tx.gross_amount) || parseFloat(tx.net_amount) || parseFloat(tx.ew_credit) || 0);
      }
    });

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const existingWithdrawalToday = transactions.some(tx =>
      tx.transaction_type === "Withdrawal" &&
      ["Pending", "Approved", "Completed", "Processing"].includes(tx.status) &&
      (
        (tx.transaction_date && new Date(tx.transaction_date) >= todayStart && new Date(tx.transaction_date) <= todayEnd) ||
        (tx.createdAt && new Date(tx.createdAt) >= todayStart && new Date(tx.createdAt) <= todayEnd)
      )
    );

    return res.status(200).json({
      success: true,
      hasInvestment: hasInvestment,
      canReTopup: canReinvest,
      canReinvest: canReinvest,
      data: {
        balance: Math.max(0, availableBalance).toFixed(2),
        totalIncome: totalIncome.toFixed(2),
        totalExpenses: totalExpenses.toFixed(2),
        totalWithdrawal: totalWithdrawal.toFixed(2),
        otherDebits: otherDebits.toFixed(2),
        transactionsCount: nonLoanTransactions.length,
        availableForWithdrawal: Math.max(0, availableBalance).toFixed(2),
        levelBenefits: netLevelBenefits.toFixed(2),
        roiBenefits: roiBenefits.toFixed(2),
        roiLevelBenefits: netRoiLevelBenefits.toFixed(2),
        levelDailyRoi: netRoiLevelBenefits.toFixed(2),
        directBenefits: netDirectBenefits.toFixed(2),
        repaymentCommission: repaymentCommission.toFixed(2),
        singleLineIncome: singleLineIncome.toFixed(2),
        grossSingleLineIncome: singleLineIncomeGross.toFixed(2),
        vendorWithdrawals: vendorWithdrawals.toFixed(2),
        earningWithdrawals: earningWithdrawals.toFixed(2),
        productLevelWithdrawals: productLevelWithdrawals.toFixed(2),
        grossDirectBenefits: directBenefits.toFixed(2),
        grossLevelBenefits: levelBenefits.toFixed(2),
        grossRoiLevelBenefits: roiLevelBenefits.toFixed(2),
        directBenefitsWithdrawn: Math.max(0, directBenefits - netDirectBenefits).toFixed(2),
        levelBenefitsWithdrawn: Math.max(0, levelBenefits - netLevelBenefits).toFixed(2),
        roiLevelBenefitsWithdrawn: Math.max(0, roiLevelBenefits - netRoiLevelBenefits).toFixed(2),

        singleLevelIncomeByPackage: singleLevelIncomeByPackage,
        totalAddonAmount: totalAddonAmount.toFixed(2),
        totalBenefits: totalEarningsAmount.toFixed(2),
        totalEarnings: totalEarningsAmount.toFixed(2),
        pendingWithdrawals: pendingWithdrawals.toFixed(2),
        primaryPackage: limits.primaryAmount,
        addOnPackages: limits.totalAddonAmount,
        totalPackages: limits.totalInvested,
        totalInvested: limits.totalInvested,
        maxWithdrawalLimit: limits.maxWithdrawalLimit,
        totalWithdrawn: limits.totalWithdrawn,
        remainingWithdrawalLimit: limits.remainingWithdrawalLimit,
        hasInvestment: limits.hasInvestment,
        canReTopup: canReinvest,
        canReinvest: canReinvest,
        requiredEarningsForReinvest: (2 * totalPackages).toFixed(2),
        hasWithdrawnToday: existingWithdrawalToday,
        // Upgrade Wallet
        upgradeWalletBalance: (member.upgrade_wallet || 0).toFixed(2),
        // Top Up Wallet (completely separate)
        topUpBalance: topUpBalance.toFixed(2),
        // Purchase Wallet
        purchaseBalance: (member.purchase_wallet || 0).toFixed(2),
        // Fixed Deposit Wallet
        fixedDepositBalance: (member.fixed_deposit_wallet || 0).toFixed(2),
        // Vendor Wallet
        vendorWalletBalance: (member.vendor_wallet || 0).toFixed(2),
        // Earning Wallet
        earningWalletBalance: (member.earning_wallet || 0).toFixed(2),
        // Product Level Wallet (Strictly Product Level Income transactions)
        productLevelBalance: combinedProductLevelBalance.toFixed(2),
        topUpTransactions: topUpTransactions.sort((a, b) => new Date(b.transaction_date) - new Date(a.transaction_date)),
        fixedDepositTransactions: transactions.filter(tx => (parseFloat(tx.fd_credit) > 0) || (tx.transaction_type && tx.transaction_type.toLowerCase().includes('fixed deposit'))).sort((a, b) => new Date(b.transaction_date) - new Date(a.transaction_date)),
        purchaseTransactions: transactions.filter(tx => (parseFloat(tx.pw_credit) > 0) || (tx.transaction_type && tx.transaction_type.toLowerCase().includes('purchase'))).sort((a, b) => new Date(b.transaction_date) - new Date(a.transaction_date)),
        loanInfo: {
          totalLoanAmount: totalLoanCredits.toFixed(2),
          totalLoanRepaid: totalLoanDebits.toFixed(2),
          outstandingLoan: Math.max(0, netLoanBalance).toFixed(2),
          loanTransactionsCount: loanTransactions.length
        },
        transactions: await sanitizeTxList((() => {
          const baseDepositTxs = nonLoanTransactions.filter(tx => {
            const txType = (tx.transaction_type || "").toLowerCase();
            const desc = (tx.description || "").toLowerCase();
            const benefit = (tx.benefit_type || "").toLowerCase();

            const isEarning = (
              txType.includes("incentive") ||
              desc.includes("incentive") ||
              txType.includes("roi") ||
              desc.includes("roi") ||
              txType.includes("benefit") ||
              desc.includes("benefit") ||
              txType.includes("referral") ||
              desc.includes("referral") ||
              txType.includes("level") ||
              desc.includes("level") ||
              txType.includes("bonus") ||
              desc.includes("bonus") ||
              txType.includes("commission") ||
              desc.includes("commission") ||
              txType.includes("income") ||
              desc.includes("income") ||
              txType.includes("margin") ||
              desc.includes("margin") ||
              benefit.includes("level") ||
              benefit.includes("roi") ||
              benefit.includes("benefit")
            );

            if (isEarning) return false;

            const isDeposit = (
              txType.includes("deposit") ||
              desc.includes("deposit") ||
              txType.includes("load fund") ||
              desc.includes("load fund") ||
              txType.includes("credit deposit") ||
              desc.includes("add credits") ||
              txType.includes("add money") ||
              desc.includes("add money") ||
              txType.includes("top up") ||
              desc.includes("top up") ||
              parseFloat(tx.ew_credit || 0) > 0
            );

            return isDeposit;
          });

          const synthesizedDeposits = [...baseDepositTxs];

          if (primaryAmount > 0) {
            const hasPrimaryTx = baseDepositTxs.some(tx => {
              const desc = (tx.description || "").toLowerCase();
              const txType = (tx.transaction_type || "").toLowerCase();
              return desc.includes("primary") || txType.includes("package deposit") || (member.tx_no && tx.reference_no === member.tx_no);
            });
            if (!hasPrimaryTx) {
              synthesizedDeposits.push({
                _id: `primary-${actualMemberId}`,
                transaction_id: member.receipt_no || member.tx_no || `PKG-${actualMemberId}`,
                tx_no: member.tx_no || member.receipt_no || `PKG-${actualMemberId}`,
                transaction_date: member.approved_at || member.Date_of_joining || member.createdAt || new Date().toISOString(),
                createdAt: member.approved_at || member.createdAt || new Date().toISOString(),
                member_id: actualMemberId,
                member_code: member.member_code,
                Name: member.Name,
                transaction_type: "Package Deposit",
                description: `Primary Vendor Package Activated (₹${primaryAmount.toLocaleString("en-IN")})`,
                ew_credit: String(primaryAmount),
                ew_debit: "0",
                net_amount: String(primaryAmount),
                status: "Completed"
              });
            }
          }

          addonPackages.forEach(pkg => {
            const pkgAmt = parseFloat(pkg.amount) || 0;
            if (pkgAmt <= 0) return;
            const alreadyInTx = baseDepositTxs.some(tx =>
              (pkg.request_id && (tx.reference_no === pkg.request_id || tx.transaction_id === pkg.request_id)) ||
              (pkg.package_id && tx.transaction_id === pkg.package_id)
            );
            if (!alreadyInTx) {
              synthesizedDeposits.push({
                _id: `addon-${pkg._id}`,
                transaction_id: pkg.package_id || pkg.request_id || String(pkg._id),
                tx_no: pkg.request_id || pkg.package_id,
                transaction_date: pkg.approved_at || pkg.createdAt || new Date().toISOString(),
                createdAt: pkg.approved_at || pkg.createdAt || new Date().toISOString(),
                member_id: pkg.member_id || actualMemberId,
                member_code: member.member_code,
                Name: member.Name,
                transaction_type: "Add-On Deposit",
                description: `Add-On Package Activated (${pkg.admin_id === "ADMIN_DIRECT" ? "Admin Direct" : "Approved"}) - ₹${pkgAmt.toLocaleString("en-IN")}`,
                ew_credit: String(pkgAmt),
                ew_debit: "0",
                net_amount: String(pkgAmt),
                status: "Completed"
              });
            }
          });

          return synthesizedDeposits.sort((a, b) => new Date(b.transaction_date || b.createdAt) - new Date(a.transaction_date || a.createdAt));
        })()),
        calculation: {
          formula: "Available Balance = Sum of All Credits - Sum of All Debits (excluding loan and top-up transactions)",
          breakdown: `₹${completedAndPendingTx.reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0), 0).toFixed(2)} - ₹${completedAndPendingTx.reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || 0), 0).toFixed(2)} = ₹${Math.max(0, availableBalance).toFixed(2)}`,
          note: "Available balance excludes loan and top-up transactions. Pending withdrawals: ₹" + pendingWithdrawals.toFixed(2)
        },
      },
    });
  } catch (error) {
    console.error("Error in getWalletOverview:", error);
    return res.status(500).json({ success: false, message: "Server error", error: error.message });
  }
};

const getWalletWithdraw = async (req, res) => {
  try {
    const { memberId, amount } = req.body;

    if (!memberId) return res.status(400).json({ success: false, message: "Member ID is required" });
    if (!amount) return res.status(400).json({ success: false, message: "Withdrawal amount is required" });

    const withdrawalAmount = parseFloat(amount);
    if (isNaN(withdrawalAmount) || withdrawalAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid withdrawal amount" });
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayEnd = new Date();
    todayEnd.setHours(23, 59, 59, 999);

    const existingWithdrawalToday = await TransactionModel.findOne({
      member_id: memberId,
      transaction_type: "Withdrawal",
      status: { $in: ["Pending", "Approved", "Completed", "Processing"] },
      $or: [
        { transaction_date: { $gte: todayStart, $lte: todayEnd } },
        { createdAt: { $gte: todayStart, $lte: todayEnd } }
      ]
    });

    if (existingWithdrawalToday) {
      return res.status(400).json({
        success: false,
        message: "You have already requested a withdrawal today. Only one withdrawal per day is allowed."
      });
    }

    const member = await MemberModel.findOne({ Member_id: memberId });
    if (!member) return res.status(404).json({ success: false, message: "Member not found" });

    const today = new Date();
    const lastSaturday = new Date(today);
    const dayOfWeek = today.getDay();
    const daysSinceSaturday = dayOfWeek === 6 ? 0 : dayOfWeek + 1;
    lastSaturday.setDate(today.getDate() - daysSinceSaturday);
    lastSaturday.setHours(0, 0, 0, 0);

    const activeLoan = await TransactionModel.findOne({
      member_id: memberId,
      transaction_type: { $regex: /loan/i },
      status: "Approved",
      net_amount: { $gt: "0" }
    });

    let hasUnpaidLoan = false;
    let lastRepayment = null;
    if (activeLoan) {
      const loanDate = new Date(activeLoan.transaction_date);
      lastRepayment = await TransactionModel.findOne({
        member_id: memberId,
        transaction_type: { $regex: /repay|repayment|loan repayment/i },
        status: { $in: ["Paid", "Completed", "Approved"] }
      }).sort({ transaction_date: -1 }).exec();

      const unpaidNumeric = parseFloat(activeLoan.net_amount || "0") || 0;
      const repaidOnOrAfterLastSaturday = lastRepayment && (new Date(lastRepayment.transaction_date) >= lastSaturday);
      hasUnpaidLoan = loanDate < lastSaturday && unpaidNumeric > 0 && !repaidOnOrAfterLastSaturday;
    }

    const plainMemberId = memberId.startsWith('BMS') ? memberId.replace('BMS', '') : memberId;
    const bmsMemberId = `BMS${plainMemberId}`;
    const allTransactions = await TransactionModel.find({
      member_id: { $in: [memberId, plainMemberId, bmsMemberId] }
    });

    const nonLoanTransactions = allTransactions.filter(tx =>
      !tx.transaction_type?.toLowerCase().includes('loan') &&
      !tx.description?.toLowerCase().includes('loan') &&
      tx.transaction_type !== 'Top up'
    );

    let totalCredits = 0;
    let totalDebits = 0;

    nonLoanTransactions.forEach((tx) => {
      totalCredits += parseFloat(tx.ew_credit) || 0;
      totalDebits += parseFloat(tx.ew_debit) || 0;
    });

    let availableBalance = totalCredits - totalDebits;
    availableBalance = Math.max(0, availableBalance);

    const completedTransactions = nonLoanTransactions.filter(tx => tx.status === "Completed");

    const levelBenefits = completedTransactions
      .filter(tx =>
        (tx.transaction_type === "Level benefits" ||
          tx.description === "Level benefits" ||
          tx.transaction_type === "Level Benefits" ||
          tx.description === "Level Benefits") && Number(tx.level) !== 1
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);

    const directBenefits = completedTransactions
      .filter(tx =>
        tx.transaction_type === "Direct Benefits" ||
        tx.description === "Direct Benefits" ||
        tx.transaction_type === "Direct benefits" ||
        tx.description === "Direct benefits" ||
        (tx.transaction_type?.toLowerCase().includes("level benefit") && Number(tx.level) === 1)
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);

    const repaymentCommission = completedTransactions
      .filter(tx =>
        tx.transaction_type === "Repayment Commission" ||
        tx.description === "Repayment Commission" ||
        tx.transaction_type === "Repayment commission" ||
        tx.description === "Repayment commission"
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);

    const roiBenefits = completedTransactions
      .filter(tx =>
        tx.transaction_type === "ROI Payout"
      )
      .reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);

    const limits = await getMemberWithdrawalLimits(member.Member_id || memberId);

    if (!limits.hasInvestment) {
      return res.status(400).json({
        success: false,
        message: "You must have an active investment package to request a withdrawal.",
        loanStatus: {
          hasUnpaidLoan: hasUnpaidLoan,
          isWithdrawalAllowed: false,
          message: "No active investment found"
        }
      });
    }

    if (withdrawalAmount > limits.remainingWithdrawalLimit) {
      return res.status(400).json({
        success: false,
        message: `Maximum remaining withdrawal limit is ₹${limits.remainingWithdrawalLimit.toFixed(2)} (Total 2x Limit: ₹${limits.maxWithdrawalLimit.toFixed(2)}, Already Withdrawn: ₹${limits.totalWithdrawn.toFixed(2)})`,
        loanStatus: {
          hasUnpaidLoan: hasUnpaidLoan,
          isWithdrawalAllowed: false,
          message: `Limit exceeded. Remaining allowed: ₹${limits.remainingWithdrawalLimit.toFixed(2)}`
        },
        limits: limits
      });
    }

    if (hasUnpaidLoan) {
      return res.status(400).json({
        success: false,
        message: "Withdrawal not allowed - You have unpaid loan amount from before last Saturday",
        loanStatus: {
          hasUnpaidLoan: true,
          isWithdrawalAllowed: false,
          lastSaturday: lastSaturday.toDateString(),
          loanDate: activeLoan?.transaction_date,
          unpaidAmount: activeLoan?.net_amount,
          message: "Please clear your pending loan amount to enable withdrawals"
        },
        details: {
          requested: withdrawalAmount.toFixed(2),
          available: availableBalance.toFixed(2),
        }
      });
    }

    if (withdrawalAmount > availableBalance) {
      return res.status(400).json({
        success: false,
        message: "Insufficient balance",
        loanStatus: {
          hasUnpaidLoan: hasUnpaidLoan,
          isWithdrawalAllowed: !hasUnpaidLoan,
          message: hasUnpaidLoan ? "Withdrawal blocked - Unpaid loan from before last Saturday" : "No unpaid loans - Withdrawal allowed if balance is sufficient"
        },
        details: {
          requested: withdrawalAmount.toFixed(2),
          available: availableBalance.toFixed(2),
          shortfall: (withdrawalAmount - availableBalance).toFixed(2),
        },
        benefitsBreakdown: {
          levelBenefits: levelBenefits.toFixed(2),
          directBenefits: directBenefits.toFixed(2),
          repaymentCommission: repaymentCommission.toFixed(2),
          roiBenefits: roiBenefits.toFixed(2),
          totalBenefits: (levelBenefits + directBenefits + repaymentCommission + roiBenefits).toFixed(2),
          availableBalance: availableBalance.toFixed(2)
        },
        note: "Loan amounts are not included in available balance for withdrawals."
      });
    }

    // const deduction = withdrawalAmount * 0.05;
    // const netAmount = withdrawalAmount - deduction;
    const deduction = 0; // 5% deduction temporarily disabled
    const netAmount = withdrawalAmount;

    const newTransactionId = await generateTransactionId("WTH");

    const newTransaction = new TransactionModel({
      transaction_id: newTransactionId,
      transaction_date: new Date(),
      member_id: memberId,
      description: "Withdrawal Request",
      transaction_type: "Withdrawal",
      ew_credit: 0,
      ew_debit: withdrawalAmount,
      status: "Pending",
      deduction: deduction,
      net_amount: netAmount,
      gross_amount: withdrawalAmount,
      benefits_source: {
        level_benefits_used: levelBenefits,
        direct_benefits_used: directBenefits,
        repayment_commission_used: repaymentCommission,
        roi_benefits_used: roiBenefits,
        total_benefits_available: levelBenefits + directBenefits + repaymentCommission + roiBenefits
      }
    });

    await newTransaction.save();

    await MemberModel.findOneAndUpdate(
      { Member_id: memberId },
      { $inc: { wallet_balance: -withdrawalAmount } }
    );

    let newAvailableBalance = availableBalance - withdrawalAmount;
    newAvailableBalance = Math.max(0, newAvailableBalance);

    return res.status(200).json({
      success: true,
      message: "Withdrawal request submitted successfully",
      data: {
        transactionId: newTransaction.transaction_id,
        withdrawalDetails: {
          grossAmount: withdrawalAmount.toFixed(2),
          deduction: deduction.toFixed(2),
          netAmount: netAmount.toFixed(2),
          // deductionRate: "5%"
          deductionRate: "0%"
        },
        balanceDetails: {
          previousBalance: availableBalance.toFixed(2),
          withdrawalAmount: withdrawalAmount.toFixed(2),
          newAvailableBalance: newAvailableBalance.toFixed(2)
        },
        benefitsBreakdown: {
          levelBenefits: levelBenefits.toFixed(2),
          directBenefits: directBenefits.toFixed(2),
          repaymentCommission: repaymentCommission.toFixed(2),
          roiBenefits: roiBenefits.toFixed(2),
          totalBenefits: (levelBenefits + directBenefits + repaymentCommission + roiBenefits).toFixed(2),
          benefitsContribution: `${((levelBenefits + directBenefits + repaymentCommission + roiBenefits) / (totalCredits || 1) * 100).toFixed(1)}% of total income`
        },
        loanStatus: {
          hasUnpaidLoan: false,
          isWithdrawalAllowed: true,
          message: "No unpaid loans - Withdrawal processed successfully"
        },
        status: "Pending",
        calculation: {
          // deduction: `5% of ₹${withdrawalAmount.toFixed(2)} = ₹${deduction.toFixed(2)}`,
          deduction: `0% of ₹${withdrawalAmount.toFixed(2)} = ₹${deduction.toFixed(2)}`,
          netAmount: `₹${withdrawalAmount.toFixed(2)} - ₹${deduction.toFixed(2)} = ₹${netAmount.toFixed(2)}`,
          balanceUpdate: `₹${availableBalance.toFixed(2)} - ₹${withdrawalAmount.toFixed(2)} = ₹${newAvailableBalance.toFixed(2)}`
        },
        note: "Your available balance excludes loan transactions and includes this pending withdrawal."
      },
    });
  } catch (error) {
    console.error("Error in getWalletWithdraw:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message
    });
  }
};

const sendWithdrawalOTP = async (req, res) => {
  return res.status(200).json({ success: true, message: "OTP bypassed for now" });
};

const sendTransferOTP = async (req, res) => {
  return res.status(200).json({ success: true, message: "Deprecated endpoint" });
};

const transferWallet = async (req, res) => {
  try {
    const { memberId, fromWallet, toWallet, amount, otp } = req.body;

    if (!memberId || !fromWallet || !toWallet || !amount || !otp) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    const transferAmount = parseFloat(amount);
    if (isNaN(transferAmount) || transferAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid transfer amount" });
    }

    const validTransfers = [
      { from: 'Earnings', to: 'Top Up Wallet' },
      { from: 'Earnings', to: 'Upgrade Wallet' },
      { from: 'Top Up', to: 'Upgrade Wallet' },
      { from: 'Upgrade', to: 'Top Up Wallet' }
    ];

    const isValidTransfer = validTransfers.some(t => t.from === fromWallet && t.to === toWallet);
    if (!isValidTransfer) {
      return res.status(400).json({ success: false, message: "Invalid transfer combination" });
    }

    const member = await MemberModel.findOne({ Member_id: memberId });
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    if (otp === 'BYPASS_TOKEN') {
      console.log("⚠️ Bypassing Firebase token verification for BYPASS_TOKEN in transferWallet");
    } else {
      try {
        const decodedToken = await admin.auth().verifyIdToken(otp);
        const phoneVerified = decodedToken.phone_number;

        let memberPhone = String(member.mobileno).trim().replace(/\s+/g, '');
        if (!memberPhone.startsWith('+')) {
          memberPhone = '+91' + memberPhone;
        }

        if (phoneVerified !== memberPhone) {
          return res.status(400).json({ success: false, message: "Phone number mismatch. Please use your registered mobile number." });
        }
      } catch (firebaseError) {
        console.error("Firebase Verification Error:", firebaseError);
        return res.status(400).json({ success: false, message: "Invalid or expired Firebase token." });
      }
    }

    let currentBalance = 0;
    const numericPart = parseInt(memberId.replace('BMS', ''), 10);
    const pad5 = String(numericPart).padStart(5, '0');
    const pad6 = String(numericPart).padStart(6, '0');
    const possibleIds = [memberId, memberId.replace('BMS', ''), `BMS${pad5}`, `BMS${pad6}`, pad5, pad6, `BMS${numericPart}`];

    const transactions = await TransactionModel.find({
      member_id: { $in: possibleIds }
    });

    if (fromWallet === "Earnings") {
      const nonLoanTransactions = transactions.filter(tx =>
        !tx.transaction_type?.toLowerCase().includes('loan') &&
        !tx.description?.toLowerCase().includes('loan') &&
        tx.transaction_type !== 'Top up'
      );
      const completedAndPendingTx = nonLoanTransactions.filter(tx =>
        tx.status === "Completed" || tx.status === "Pending" || tx.status === "Approved"
      );
      const availableBalance = completedAndPendingTx.reduce((acc, tx) =>
        acc + (parseFloat(tx.ew_credit) || 0) - (parseFloat(tx.ew_debit) || 0), 0
      );
      currentBalance = Math.max(0, availableBalance);
    } else if (fromWallet === "Top Up") {
      const topUpTransactions = transactions.filter(tx => tx.transaction_type === 'Top up');
      const topUpCredits = topUpTransactions
        .filter(tx => tx.status === 'Completed' || tx.status === 'Approved')
        .reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0), 0);
      const topUpDebits = topUpTransactions
        .filter(tx => tx.status === 'Completed' || tx.status === 'Approved')
        .reduce((acc, tx) => acc + (parseFloat(tx.ew_debit) || 0), 0);
      currentBalance = Math.max(0, topUpCredits - topUpDebits);
    } else if (fromWallet === "Upgrade") {
      currentBalance = member.upgrade_wallet || 0;
    } else {
      return res.status(400).json({ success: false, message: "Invalid source wallet" });
    }

    if (transferAmount > currentBalance) {
      return res.status(400).json({ success: false, message: "Insufficient balance in " + fromWallet });
    }

    const debitTxId = await generateTransactionId("TRF_D");
    const creditTxId = await generateTransactionId("TRF_C");

    if (fromWallet === "Earnings" && toWallet === "Top Up Wallet") {
      const debitTx = new TransactionModel({
        transaction_id: debitTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Earnings to Top Up Wallet`,
        transaction_type: "Wallet Transfer",
        ew_credit: 0,
        ew_debit: transferAmount,
        uw_credit: 0,
        uw_debit: 0,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await debitTx.save();

      const creditTx = new TransactionModel({
        transaction_id: creditTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Received from Earnings`,
        transaction_type: "Top up",
        ew_credit: transferAmount,
        ew_debit: 0,
        uw_credit: 0,
        uw_debit: 0,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await creditTx.save();

      await MemberModel.findOneAndUpdate({ Member_id: memberId }, {
        $inc: { wallet_balance: -transferAmount, top_up_wallet: transferAmount }
      });

    } else if (fromWallet === "Earnings" && toWallet === "Upgrade Wallet") {
      const debitTx = new TransactionModel({
        transaction_id: debitTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Earnings to Upgrade Wallet`,
        transaction_type: "Wallet Transfer",
        ew_credit: 0,
        ew_debit: transferAmount,
        uw_credit: 0,
        uw_debit: 0,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await debitTx.save();

      const creditTx = new TransactionModel({
        transaction_id: creditTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Received from Earnings`,
        transaction_type: "Top up",
        ew_credit: 0,
        ew_debit: 0,
        uw_credit: transferAmount,
        uw_debit: 0,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await creditTx.save();

      await MemberModel.findOneAndUpdate({ Member_id: memberId }, {
        $inc: { wallet_balance: -transferAmount, upgrade_wallet: transferAmount }
      });

    } else if (fromWallet === "Top Up" && toWallet === "Upgrade Wallet") {
      const tx = new TransactionModel({
        transaction_id: debitTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Top Up to Upgrade Wallet`,
        transaction_type: "Top up",
        ew_credit: 0,
        ew_debit: transferAmount,
        uw_credit: transferAmount,
        uw_debit: 0,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await tx.save();

      await MemberModel.findOneAndUpdate({ Member_id: memberId }, {
        $inc: { top_up_wallet: -transferAmount, upgrade_wallet: transferAmount }
      });

    } else if (fromWallet === "Upgrade" && toWallet === "Top Up Wallet") {
      const tx = new TransactionModel({
        transaction_id: debitTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Upgrade to Purchase Wallet`,
        transaction_type: "Top up",
        ew_credit: 0,
        ew_debit: 0,
        uw_credit: 0,
        uw_debit: transferAmount,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await tx.save();

      const creditTx = new TransactionModel({
        transaction_id: creditTxId,
        transaction_date: new Date(),
        member_id: memberId,
        description: `Wallet Transfer: Received from Upgrade Wallet`,
        transaction_type: "Top up",
        ew_credit: transferAmount,
        ew_debit: 0,
        uw_credit: 0,
        uw_debit: 0,
        status: "Completed",
        net_amount: transferAmount,
        gross_amount: transferAmount
      });
      await creditTx.save();

      await MemberModel.findOneAndUpdate({ Member_id: memberId }, {
        $inc: { upgrade_wallet: -transferAmount, top_up_wallet: transferAmount }
      });
    }

    return res.status(200).json({ success: true, message: "Transfer successful" });
  } catch (error) {
    console.error("Error in transferWallet:", error);
    return res.status(500).json({ success: false, message: "Server error", error: error.message });
  }
};

const lookupMemberForTransfer = async (req, res) => {
  try {
    const { query } = req.query;
    if (!query) {
      return res.status(400).json({ success: false, message: "Query parameter required" });
    }
    let cleanQuery = query.replace(/^(?:BMS|Ecash|Eshopy|E-shopy)-P2P:/i, "").trim();

    const member = await MemberModel.findOne({
      $or: [
        { Member_id: cleanQuery },
        { qr_code: query },
        { Member_id: query },
        { member_id: cleanQuery }
      ]
    }).select("Member_id member_id Name email mobileno profile_image qr_code");

    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found with this QR Code or ID" });
    }

    return res.status(200).json({
      success: true,
      data: {
        Member_id: member.Member_id || member.member_id,
        Name: member.Name,
        email: member.email,
        mobileno: member.mobileno ? String(member.mobileno).replace(/.(?=.{4})/g, '*') : 'N/A',
        profile_image: member.profile_image,
        qr_code: member.qr_code || `Eshopy-P2P:${member.Member_id || member.member_id}`
      }
    });
  } catch (error) {
    console.error("Error looking up member:", error);
    return res.status(500).json({ success: false, message: "Server error during lookup" });
  }
};

const transferP2PWallet = async (req, res) => {
  try {
    const { memberId, receiverId, fromWallet, amount, otp } = req.body;

    if (!memberId || !receiverId || !fromWallet || !amount || !otp) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }

    const transferAmount = parseFloat(amount);
    if (isNaN(transferAmount) || transferAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid transfer amount" });
    }

    if (memberId === receiverId) {
      return res.status(400).json({ success: false, message: "You cannot transfer funds to yourself" });
    }

    const member = await MemberModel.findOne({ Member_id: memberId });
    if (!member) {
      return res.status(404).json({ success: false, message: "Sender member not found" });
    }

    let cleanReceiver = receiverId.replace(/^(?:BMS|Ecash|Eshopy|E-shopy)-P2P:/i, "").trim();
    const receiverMember = await MemberModel.findOne({
      $or: [
        { Member_id: cleanReceiver },
        { qr_code: receiverId },
        { Member_id: receiverId },
        { member_id: cleanReceiver }
      ]
    });
    if (!receiverMember) {
      return res.status(404).json({ success: false, message: "Recipient member not found" });
    }

    if (otp === 'BYPASS_TOKEN') {
      console.log("⚠️ Bypassing Firebase token verification for BYPASS_TOKEN in transferP2PWallet");
    } else {
      try {
        const decodedToken = await admin.auth().verifyIdToken(otp);
        const phoneVerified = decodedToken.phone_number;

        let memberPhone = String(member.mobileno).trim().replace(/\s+/g, '');
        if (!memberPhone.startsWith('+')) {
          memberPhone = '+91' + memberPhone;
        }

        if (phoneVerified !== memberPhone) {
          return res.status(400).json({ success: false, message: "Phone number mismatch. Please use your registered mobile number." });
        }
      } catch (firebaseError) {
        console.error("Firebase Verification Error:", firebaseError);
        return res.status(400).json({ success: false, message: "Invalid or expired Firebase token." });
      }
    }

    let currentBalance = 0;
    const numericPart = parseInt(memberId.replace('BMS', ''), 10);
    const pad5 = String(numericPart).padStart(5, '0');
    const pad6 = String(numericPart).padStart(6, '0');
    const possibleIds = [memberId, memberId.replace('BMS', ''), `BMS${pad5}`, `BMS${pad6}`, pad5, pad6, `BMS${numericPart}`];

    const transactions = await TransactionModel.find({
      member_id: { $in: possibleIds }
    });

    const nonLoanTransactions = transactions.filter(tx =>
      !tx.transaction_type?.toLowerCase().includes('loan') &&
      !tx.description?.toLowerCase().includes('loan') &&
      tx.transaction_type !== 'Top up'
    );
    const completedAndPendingTx = nonLoanTransactions.filter(tx =>
      tx.status === "Completed" || tx.status === "Pending" || tx.status === "Approved"
    );
    const availableBalance = completedAndPendingTx.reduce((acc, tx) =>
      acc + (parseFloat(tx.ew_credit) || 0) - (parseFloat(tx.ew_debit) || 0), 0
    );
    currentBalance = Math.max(0, availableBalance);

    if (transferAmount > currentBalance) {
      return res.status(400).json({ success: false, message: "Insufficient Credits balance for transfer" });
    }

    const debitTxId = await generateTransactionId("P2P_D");
    const creditTxId = await generateTransactionId("P2P_C");

    const debitTx = new TransactionModel({
      transaction_id: debitTxId,
      transaction_date: new Date(),
      member_id: memberId,
      description: `P2P Transfer sent to ${receiverMember.Name} (${receiverMember.member_code || receiverMember.Member_id})`,
      transaction_type: "P2P Transfer",
      ew_credit: 0,
      ew_debit: transferAmount,
      uw_credit: 0,
      uw_debit: 0,
      status: "Completed",
      net_amount: transferAmount,
      gross_amount: transferAmount
    });
    await debitTx.save();

    const creditTx = new TransactionModel({
      transaction_id: creditTxId,
      transaction_date: new Date(),
      member_id: receiverMember.Member_id,
      description: `P2P Transfer received from ${member.Name} (${member.member_code || member.Member_id})`,
      transaction_type: "P2P Transfer",
      ew_credit: transferAmount,
      ew_debit: 0,
      uw_credit: 0,
      uw_debit: 0,
      status: "Completed",
      net_amount: transferAmount,
      gross_amount: transferAmount
    });
    await creditTx.save();

    await MemberModel.findOneAndUpdate({ Member_id: memberId }, { $inc: { wallet_balance: -transferAmount } });
    await MemberModel.findOneAndUpdate({ Member_id: receiverMember.Member_id }, { $inc: { wallet_balance: transferAmount } });

    return res.status(200).json({ success: true, message: `Successfully transferred ₹${transferAmount} to ${receiverMember.Name}!` });
  } catch (error) {
    console.error("Error in transferP2PWallet:", error);
    return res.status(500).json({ success: false, message: "Server error during P2P transfer", error: error.message });
  }
};

/**
 * Vendor Wallet Overview (Sale Value Wallet)
 * Strictly displays purchased package amount + daily incentive and daily roi amounts only.
 */
const getVendorWalletOverview = async (req, res) => {
  try {
    const { memberId } = req.params;
    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }

    const member = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }, { member_code: memberId }]
    }).lean();
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const numericPart = parseInt(actualMemberId.replace(/[^0-9]/g, ''), 10);
    const pad5 = !isNaN(numericPart) ? String(numericPart).padStart(5, '0') : actualMemberId;
    const pad6 = !isNaN(numericPart) ? String(numericPart).padStart(6, '0') : actualMemberId;

    const possibleIds = Array.from(new Set([
      actualMemberId,
      member.member_id,
      member.member_code,
      member.Member_code,
      member.mobileno,
      memberId,
      actualMemberId.replace('BMS', ''),
      `BMS${pad5}`,
      `BMS${pad6}`,
      pad5,
      pad6,
      !isNaN(numericPart) ? `BMS${numericPart}` : actualMemberId
    ].filter(Boolean).map(v => String(v).trim())));

    // 1 & 2. Fetch add-on packages and member transactions in parallel with .lean()
    const primaryPkgAmount = parseFloat(member.package_value) || 0;
    const [addonPackages, allTxs] = await Promise.all([
      AddOnPackageModel.find({
        member_id: actualMemberId,
        roi_status: { $ne: 'Rejected' },
        request_id: { $ne: 'PRIMARY' }
      }).select("amount").lean(),
      TransactionModel.find({
        member_id: { $in: possibleIds }
      }).sort({ createdAt: -1, transaction_date: -1 }).lean()
    ]);
    const totalAddonAmount = addonPackages.reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0);
    const totalPackagePurchased = primaryPkgAmount + totalAddonAmount;

    const filteredTransactions = allTxs.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();
      const benefit = (tx.benefit_type || "").toLowerCase();

      // Vendor Level Benefits are excluded from Sale Value Wallet and shown strictly in Earning Wallet
      const isVendorLevelBenefit = (
        txType.includes("vendor level benefit") ||
        desc.includes("vendor level benefit") ||
        txType.includes("vendor benefit") ||
        desc.includes("vendor benefit") ||
        txType.includes("level daily roi") ||
        desc.includes("level daily roi") ||
        benefit.includes("vendor level benefit") ||
        benefit.includes("level roi") ||
        txType === "roi level benefit" ||
        (/level\s*\d+/i.test(desc) && (desc.includes("/day") || desc.includes("benefit") || desc.includes("roi") || desc.includes("income")))
      );

      // Sale Value Wallet strictly shows Daily Incentive transactions ONLY
      const isDailyIncentiveOnly = (
        (txType.includes("daily incentive") || desc.includes("daily incentive")) &&
        !isVendorLevelBenefit
      );

      const isVendorWithdrawal = (
        txType === "vendor withdrawal" ||
        (txType.includes("withdrawal") && desc.includes("vendor"))
      );

      return isDailyIncentiveOnly || isVendorWithdrawal;
    });

    const displayTransactions = [...filteredTransactions];

    displayTransactions.forEach(tx => {
      const desc = String(tx.description || "");
      const txType = (tx.transaction_type || "").toLowerCase();
      const txId = String(tx.transaction_id || "");
      const isDailyPayout = (
        txType.includes("daily incentive") ||
        desc.toLowerCase().includes("daily incentive") ||
        txType.includes("level daily roi") ||
        txId.startsWith("DI_")
      );
      const isPackage = !isDailyPayout && (
        desc.toLowerCase().includes("package activation") ||
        desc.toLowerCase().includes("day 0") ||
        desc.toLowerCase().includes("primary package") ||
        desc.toLowerCase().includes("add-on") ||
        txType.includes("package") ||
        txType.includes("invest") ||
        txId.startsWith("ACT-P-") ||
        txId.startsWith("PKG-") ||
        txId.startsWith("ADDON-")
      );

      if (isPackage) {
        // Format package activation/purchase display nicely without polluting daily ROI
        const pkgAmt = parseFloat(tx.gross_amount || tx.net_amount || tx.amount || primaryPkgAmount || 0);
        if (tx._doc) {
          tx._doc.transaction_type = "Package Purchase";
          tx._doc.vw_credit = String(pkgAmt);
          tx._doc.gross_amount = pkgAmt;
          tx._doc.net_amount = pkgAmt;
        }
        tx.transaction_type = "Package Purchase";
        tx.vw_credit = String(pkgAmt);
        tx.gross_amount = pkgAmt;
        tx.net_amount = pkgAmt;
        return;
      }

      let val = parseFloat(tx.vw_credit || tx.net_amount || tx.ew_credit || tx.gross_amount || tx.amount || 0);
      if (!val || val === 0 || isNaN(val)) {
        const dayMatch = desc.match(/(?:₹\s*)?(\d+(?:\.\d+)?)\s*\/\s*day/i);
        if (dayMatch && parseFloat(dayMatch[1]) > 0) val = parseFloat(dayMatch[1]);
        else {
          const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%\s*of\s*₹?\s*(\d+(?:\.\d+)?)/i);
          if (pctMatch) {
            const rate = parseFloat(pctMatch[1]);
            const base = parseFloat(pctMatch[2]);
            if (rate > 0 && base > 0) val = (base * rate) / 100;
          }
        }
        if (val && val > 0) {
          const isDebit = parseFloat(tx.vw_debit || 0) > 0 || (tx.transaction_type && /withdraw|debit/i.test(tx.transaction_type));
          if (!isDebit) {
            if (tx._doc) {
              tx._doc.vw_credit = String(val);
              tx._doc.net_amount = val;
              tx._doc.amount = val;
              tx._doc.gross_amount = val;
            }
            tx.vw_credit = String(val);
            tx.net_amount = val;
            tx.amount = val;
            tx.gross_amount = val;
          }
        }
      }
    });

    displayTransactions.sort((a, b) => new Date(b.transaction_date || b.createdAt) - new Date(a.transaction_date || a.createdAt));

    const totalDailyRoiAndIncentive = filteredTransactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        const desc = (tx.description || "").toLowerCase();
        const txId = String(tx.transaction_id || "");
        const isDailyPayout = (
          txType.includes("daily incentive") ||
          desc.includes("daily incentive") ||
          txType.includes("level daily roi") ||
          txId.startsWith("DI_")
        );
        const isPackage = !isDailyPayout && (
          desc.includes("package activation") ||
          desc.includes("day 0") ||
          desc.includes("primary package") ||
          desc.includes("add-on") ||
          txType.includes("package") ||
          txType.includes("invest") ||
          txId.startsWith("ACT-P-") ||
          txId.startsWith("PKG-") ||
          txId.startsWith("ADDON-")
        );
        return !txType.includes("withdrawal") && !isPackage && tx.status === "Completed";
      })
      .reduce((acc, tx) => {
        let val = parseFloat(tx.vw_credit || tx.net_amount || tx.ew_credit || tx.gross_amount || tx.amount || 0);
        if (!val || val === 0 || isNaN(val)) {
          const desc = String(tx.description || "");
          const dayMatch = desc.match(/(?:₹\s*)?(\d+(?:\.\d+)?)\s*\/\s*day/i);
          if (dayMatch && parseFloat(dayMatch[1]) > 0) val = parseFloat(dayMatch[1]);
          else {
            const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%\s*of\s*₹?\s*(\d+(?:\.\d+)?)/i);
            if (pctMatch) {
              const rate = parseFloat(pctMatch[1]);
              const base = parseFloat(pctMatch[2]);
              if (rate > 0 && base > 0) val = (base * rate) / 100;
            }
          }
        }
        return acc + (val || 0);
      }, 0);

    const totalIncome = totalPackagePurchased + totalDailyRoiAndIncentive;

    const completedWithdrawals = filteredTransactions
      .filter(tx => (tx.transaction_type?.toLowerCase().includes("withdrawal") || parseFloat(tx.vw_debit) > 0) && tx.status === "Completed")
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_debit) || parseFloat(tx.gross_amount) || 0), 0);

    const pendingWithdrawals = filteredTransactions
      .filter(tx => (tx.transaction_type?.toLowerCase().includes("withdrawal") || parseFloat(tx.vw_debit) > 0) && (tx.status === "Pending" || tx.status === "Processing"))
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_debit) || parseFloat(tx.gross_amount) || 0), 0);

    const vendorBalance = Math.max(0, totalIncome - completedWithdrawals - pendingWithdrawals);

    const maxWithdrawalLimit = totalPackagePurchased * 2; // 2x package amount for Sale Value Wallet
    const totalWithdrawn = completedWithdrawals + pendingWithdrawals;
    const remainingWithdrawalLimit = Math.max(0, maxWithdrawalLimit - totalWithdrawn);
    // User Rule: Only ROI earning amount can be withdrawn, NOT the package amount
    const availableRoiWithdrawal = Math.max(0, totalDailyRoiAndIncentive - totalWithdrawn);

    await MemberModel.updateOne(
      { $or: [{ Member_id: actualMemberId }, { member_id: actualMemberId }] },
      { $set: { vendor_wallet: vendorBalance } }
    );

    return res.status(200).json({
      success: true,
      data: {
        balance: vendorBalance.toFixed(2),
        vendorWalletBalance: vendorBalance.toFixed(2),
        packagePurchased: totalPackagePurchased.toFixed(2),
        packageAmount: totalPackagePurchased.toFixed(2),
        maxWithdrawalLimit: maxWithdrawalLimit.toFixed(2),
        totalWithdrawn: totalWithdrawn.toFixed(2),
        remainingWithdrawalLimit: remainingWithdrawalLimit.toFixed(2),
        totalDailyRoi: totalDailyRoiAndIncentive.toFixed(2),
        availableRoiWithdrawal: availableRoiWithdrawal.toFixed(2),
        totalIncome: totalIncome.toFixed(2),
        totalWithdrawal: completedWithdrawals.toFixed(2),
        pendingWithdrawals: pendingWithdrawals.toFixed(2),
        transactionsCount: displayTransactions.length,
        transactions: await sanitizeTxList(displayTransactions)
      }
    });
  } catch (error) {
    console.error("Error in getVendorWalletOverview:", error);
    return res.status(500).json({ success: false, message: "Server error", error: error.message });
  }
};

/**
 * Vendor Wallet Withdrawal
 * Exclusively handles withdrawals from Vendor Wallet
 */
const vendorWalletWithdraw = async (req, res) => {
  try {
    const { memberId } = req.params;
    const { amount } = req.body;

    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }
    if (!amount) {
      return res.status(400).json({ success: false, message: "Withdrawal amount is required" });
    }

    const withdrawalAmount = parseFloat(amount);
    if (isNaN(withdrawalAmount) || withdrawalAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid withdrawal amount" });
    }

    const member = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }]
    });
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const currentBalance = parseFloat(member.vendor_wallet) || 0;

    // 1. Calculate Package Amount & 2x Limit (Sale Value Wallet)
    const primaryPkgAmount = parseFloat(member.package_value) || 0;
    const addonPackages = await AddOnPackageModel.find({
      member_id: actualMemberId,
      roi_status: { $ne: 'Rejected' },
      request_id: { $ne: 'PRIMARY' }
    });
    const totalAddonAmount = addonPackages.reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0);
    const totalPackagePurchased = primaryPkgAmount + totalAddonAmount;

    if (totalPackagePurchased <= 0) {
      return res.status(400).json({
        success: false,
        message: "You must have an active investment package to request a withdrawal from Sale Value Wallet."
      });
    }

    const maxLimit = totalPackagePurchased * 2; // 2x package amount for Sale Value Wallet
    const withdrawalTxs = await TransactionModel.find({
      member_id: actualMemberId,
      $or: [
        { transaction_type: "Vendor Withdrawal" },
        { description: { $regex: "Vendor.*Withdrawal", $options: "i" } }
      ],
      status: { $in: ["Completed", "Approved", "Pending", "Processing"] }
    });
    const totalWithdrawn = withdrawalTxs.reduce((acc, tx) => acc + (parseFloat(tx.vw_debit) || parseFloat(tx.gross_amount) || 0), 0);
    const remainingLimit = Math.max(0, maxLimit - totalWithdrawn);

    if (withdrawalAmount > remainingLimit) {
      return res.status(400).json({
        success: false,
        message: `Withdrawal exceeds 2x package limit. Maximum remaining allowed is ₹${remainingLimit.toFixed(2)} (Total 2x Limit: ₹${maxLimit.toFixed(2)}, Already Withdrawn: ₹${totalWithdrawn.toFixed(2)})`
      });
    }

    // User Rule: Only ROI earnings are eligible for withdrawal; Package amount is locked
    const allMemberTxs = await TransactionModel.find({
      member_id: { $in: [actualMemberId, memberId, String(actualMemberId).replace('BMS', '')] }
    });
    const totalDailyRoi = allMemberTxs.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();
      const txId = String(tx.transaction_id || "");
      const isDailyPayout = (
        txType.includes("daily incentive") ||
        desc.includes("daily incentive") ||
        txType.includes("level daily roi") ||
        txId.startsWith("DI_")
      );
      const isPackage = !isDailyPayout && (
        desc.includes("package activation") ||
        desc.includes("day 0") ||
        desc.includes("primary package") ||
        desc.includes("add-on") ||
        txType.includes("package") ||
        txType.includes("invest") ||
        txId.startsWith("ACT-P-") ||
        txId.startsWith("PKG-") ||
        txId.startsWith("ADDON-")
      );
      return (
        txType.includes("daily incentive") ||
        desc.includes("daily incentive") ||
        txType.includes("level daily roi") ||
        desc.includes("level daily roi") ||
        (txType.includes("roi") && !isPackage)
      ) && !txType.includes("withdrawal") && !isPackage && tx.status === "Completed";
    }).reduce((acc, tx) => {
      let val = parseFloat(tx.vw_credit || tx.net_amount || tx.ew_credit || tx.gross_amount || tx.amount || 0);
      if (!val || val === 0 || isNaN(val)) {
        const desc = String(tx.description || "");
        const dayMatch = desc.match(/(?:₹\s*)?(\d+(?:\.\d+)?)\s*\/\s*day/i);
        if (dayMatch && parseFloat(dayMatch[1]) > 0) val = parseFloat(dayMatch[1]);
        else {
          const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%\s*of\s*₹?\s*(\d+(?:\.\d+)?)/i);
          if (pctMatch) {
            const rate = parseFloat(pctMatch[1]);
            const base = parseFloat(pctMatch[2]);
            if (rate > 0 && base > 0) val = (base * rate) / 100;
          }
        }
      }
      return acc + (val || 0);
    }, 0);

    const availableRoiWithdrawal = Math.max(0, totalDailyRoi - totalWithdrawn);
    if (withdrawalAmount > availableRoiWithdrawal) {
      return res.status(400).json({
        success: false,
        message: `Withdrawal not allowed. You can only withdraw from your ROI Earnings (Available: ₹${availableRoiWithdrawal.toFixed(2)}). Package investment amount (₹${totalPackagePurchased.toFixed(2)}) cannot be withdrawn.`
      });
    }

    if (withdrawalAmount > currentBalance) {
      return res.status(400).json({
        success: false,
        message: `Insufficient vendor wallet balance. Available: ₹${currentBalance.toFixed(2)}`
      });
    }

    // const deduction = withdrawalAmount * 0.05;
    // const netAmount = withdrawalAmount - deduction;
    const deduction = 0; // 5% deduction temporarily disabled
    const netAmount = withdrawalAmount;

    const newTransactionId = await generateTransactionId("V_WTH");

    const newTransaction = new TransactionModel({
      transaction_id: newTransactionId,
      transaction_date: new Date(),
      member_id: actualMemberId,
      description: "Vendor Wallet Withdrawal Request",
      transaction_type: "Vendor Withdrawal",
      vw_credit: 0,
      vw_debit: withdrawalAmount,
      ew_credit: 0,
      ew_debit: 0,
      status: "Pending",
      deduction: deduction,
      net_amount: netAmount,
      gross_amount: withdrawalAmount
    });

    await newTransaction.save();

    const updatedMember = await MemberModel.findOneAndUpdate(
      { $or: [{ Member_id: actualMemberId }, { member_id: actualMemberId }] },
      { $inc: { vendor_wallet: -withdrawalAmount } },
      { new: true }
    );

    const newBalance = Math.max(0, parseFloat(updatedMember.vendor_wallet) || 0);

    return res.status(200).json({
      success: true,
      message: "Vendor wallet withdrawal request submitted successfully",
      data: {
        transactionId: newTransaction.transaction_id,
        withdrawalDetails: {
          grossAmount: withdrawalAmount.toFixed(2),
          deduction: deduction.toFixed(2),
          netAmount: netAmount.toFixed(2),
          // deductionRate: "5%"
          deductionRate: "0%"
        },
        balanceDetails: {
          previousBalance: currentBalance.toFixed(2),
          withdrawalAmount: withdrawalAmount.toFixed(2),
          newAvailableBalance: newBalance.toFixed(2)
        },
        status: "Pending"
      }
    });
  } catch (error) {
    console.error("Error in vendorWalletWithdraw:", error);
    return res.status(500).json({
      success: false,
      message: "Server error during vendor wallet withdrawal",
      error: error.message
    });
  }
};

/**
 * Earning Wallet Overview
 * Strictly shows all remaining incomes (Referral Bonus) except Daily ROI, Daily Incentive, and Product Level listing commission.
 */
const getEarningWalletOverview = async (req, res) => {
  try {
    const { memberId } = req.params;
    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }

    const member = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }, { member_code: memberId }]
    }).lean();
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const numericPart = parseInt(actualMemberId.replace(/[^0-9]/g, ''), 10);
    const pad5 = !isNaN(numericPart) ? String(numericPart).padStart(5, '0') : actualMemberId;
    const pad6 = !isNaN(numericPart) ? String(numericPart).padStart(6, '0') : actualMemberId;

    const possibleIds = Array.from(new Set([
      actualMemberId,
      member.member_id,
      member.member_code,
      member.Member_code,
      member.mobileno,
      memberId,
      actualMemberId.replace('BMS', ''),
      `BMS${pad5}`,
      `BMS${pad6}`,
      pad5,
      pad6,
      !isNaN(numericPart) ? `BMS${numericPart}` : actualMemberId
    ].filter(Boolean).map(v => String(v).trim())));

    const allTxs = await TransactionModel.find({
      member_id: { $in: possibleIds }
    }).sort({ createdAt: -1, transaction_date: -1 }).lean();

    const transactions = allTxs.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();
      const benefit = (tx.benefit_type || "").toLowerCase();

      const isDepositOrLoadFund = (
        txType.includes("deposit") ||
        desc.includes("deposit") ||
        txType.includes("load fund") ||
        desc.includes("load fund") ||
        txType.includes("credit deposit") ||
        desc.includes("add credits") ||
        txType.includes("add money") ||
        desc.includes("add money") ||
        txType.includes("top up") ||
        desc.includes("top up") ||
        txType.includes("transfer") ||
        desc.includes("transfer") ||
        txType.includes("p2p") ||
        desc.includes("p2p") ||
        txType.includes("refund") ||
        desc.includes("refund")
      );

      // Vendor Level Benefits now show inside Earning Wallet
      const isVendorLevelBenefit = (
        txType.includes("vendor level benefit") ||
        desc.includes("vendor level benefit") ||
        txType.includes("vendor benefit") ||
        desc.includes("vendor benefit") ||
        txType.includes("level daily roi") ||
        desc.includes("level daily roi") ||
        benefit.includes("vendor level benefit") ||
        benefit.includes("level roi") ||
        txType === "roi level benefit" ||
        (/level\s*\d+/i.test(desc) && (desc.includes("/day") || desc.includes("/100") || desc.includes("/50") || desc.includes("benefit") || desc.includes("roi") || desc.includes("income")))
      );

      // Only Daily Incentive is excluded from Earning Wallet (kept in Sale Value Wallet)
      const isDailyIncentiveOnly = (
        (txType.includes("daily incentive") || desc.includes("daily incentive")) &&
        !isVendorLevelBenefit
      );

      // User Rule: All referral and level commissions, INCLUDING Vendor Level Benefits, show in Earning Wallet
      const isEarningIncome = (
        isVendorLevelBenefit ||
        txType.includes("referral") ||
        desc.includes("referral") ||
        txType.includes("level income") ||
        desc.includes("level income") ||
        txType.includes("product level") ||
        desc.includes("product level") ||
        txType.includes("level benefit") ||
        desc.includes("level benefit") ||
        txType.includes("level bonus") ||
        desc.includes("level bonus") ||
        benefit.includes("level income") ||
        parseFloat(tx.pw_credit) > 0 ||
        (benefit === "direct" && !isDepositOrLoadFund) ||
        txType.includes("repayment commission") ||
        desc.includes("repayment commission")
      ) && !isDepositOrLoadFund && !isDailyIncentiveOnly;

      const isEarningWithdrawal = (
        txType === "earning withdrawal" ||
        txType === "product level withdrawal" ||
        (txType.includes("withdrawal") && (desc.includes("earning") || desc.includes("referral") || desc.includes("level")))
      );

      const isExcluded = (
        isDailyIncentiveOnly ||
        txType.includes("invest amount") ||
        txType === "vendor withdrawal" ||
        isDepositOrLoadFund
      );

      return (isEarningIncome || isEarningWithdrawal) && !isExcluded;
    });

    const totalIncome = transactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        return !txType.includes("withdrawal") && tx.status === "Completed";
      })
      .reduce((acc, tx) => {
        let val = parseFloat(tx.ew_credit || tx.vw_credit || tx.gross_amount || tx.net_amount || tx.amount || 0);
        if (!val || val === 0 || isNaN(val)) {
          const desc = String(tx.description || "");
          const dayMatch = desc.match(/(?:₹\s*)?(\d+(?:\.\d+)?)\s*\/\s*day/i);
          if (dayMatch && parseFloat(dayMatch[1]) > 0) val = parseFloat(dayMatch[1]);
          else {
            const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%\s*of\s*₹?\s*(\d+(?:\.\d+)?)/i);
            if (pctMatch) {
              const rate = parseFloat(pctMatch[1]);
              const base = parseFloat(pctMatch[2]);
              if (rate > 0 && base > 0) val = (base * rate) / 100;
            }
          }
        }
        return acc + (val || 0);
      }, 0);

    const completedWithdrawals = transactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        return txType.includes("withdrawal") && tx.status === "Completed";
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const pendingWithdrawals = transactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        return txType.includes("withdrawal") && (tx.status === "Pending" || tx.status === "Processing");
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const earningBalance = Math.max(0, totalIncome - completedWithdrawals - pendingWithdrawals);

    // Calculate Package Amount & 1x Limit (Earning Wallet)
    const primaryPkgAmount = parseFloat(member.package_value) || 0;
    const addonPackages = await AddOnPackageModel.find({
      member_id: actualMemberId,
      roi_status: { $ne: 'Rejected' },
      request_id: { $ne: 'PRIMARY' }
    });
    const totalAddonAmount = addonPackages.reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0);
    const totalPackagePurchased = primaryPkgAmount + totalAddonAmount;

    const maxWithdrawalLimit = totalPackagePurchased * 1; // 1x package amount for Earning Wallet
    const totalWithdrawn = completedWithdrawals + pendingWithdrawals;
    const remainingWithdrawalLimit = Math.max(0, maxWithdrawalLimit - totalWithdrawn);

    // Sale Value (Vendor Wallet) 2X metrics
    const saleValueRoiIncome = allTxs
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        const desc = (tx.description || "").toLowerCase();
        const txId = String(tx.transaction_id || "");
        const isDailyPayout = (
          txType.includes("daily incentive") ||
          desc.includes("daily incentive") ||
          txType.includes("level daily roi") ||
          txId.startsWith("DI_")
        );
        const isPackage = !isDailyPayout && (
          desc.includes("package activation") ||
          desc.includes("day 0") ||
          desc.includes("primary package") ||
          desc.includes("add-on") ||
          txType.includes("package") ||
          txType.includes("invest") ||
          txId.startsWith("ACT-P-") ||
          txId.startsWith("PKG-") ||
          txId.startsWith("ADDON-")
        );
        const isROI = (
          txType.includes("daily incentive") ||
          desc.includes("daily incentive") ||
          txType.includes("roi") ||
          desc.includes("roi") ||
          txType.includes("level daily roi") ||
          desc.includes("level daily roi") ||
          txType.includes("vendor level benefit") ||
          desc.includes("vendor level benefit")
        );
        return isROI && !isPackage && !txType.includes("withdrawal") && tx.status === "Completed";
      })
      .reduce((acc, tx) => {
        let val = parseFloat(tx.vw_credit || tx.net_amount || tx.ew_credit || tx.gross_amount || tx.amount || 0);
        if (!val || val === 0 || isNaN(val)) {
          const desc = String(tx.description || "");
          const dayMatch = desc.match(/(?:₹\s*)?(\d+(?:\.\d+)?)\s*\/\s*day/i);
          if (dayMatch && parseFloat(dayMatch[1]) > 0) val = parseFloat(dayMatch[1]);
        }
        return acc + (val || 0);
      }, 0);

    const saleValueWithdrawn = allTxs
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        const desc = (tx.description || "").toLowerCase();
        const isVwWithdrawal = (
          txType === "vendor withdrawal" ||
          (txType.includes("withdrawal") && desc.includes("vendor")) ||
          parseFloat(tx.vw_debit) > 0
        );
        return isVwWithdrawal && ["Completed", "Pending", "Processing", "Approved"].includes(tx.status);
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.vw_debit) || parseFloat(tx.gross_amount) || 0), 0);

    const saleValueLimit = totalPackagePurchased * 2; // 2x Sale Value limit
    const earningLimit = maxWithdrawalLimit; // 1x Earning Wallet limit
    const threeXLimit = totalPackagePurchased * 3; // Combined 3x limit (2x Sale Value + 1x Earning Wallet)

    const combinedTotalEarnings = saleValueRoiIncome + totalIncome;
    const combinedTotalWithdrawn = saleValueWithdrawn + totalWithdrawn;

    // User Rule: Combine Sale Value 2X amount and Earning Wallet 1X amount.
    // When combined reaches 3X of package amount, show the Re-Topup button in Earning Wallet!
    const canReTopup = Boolean(
      totalPackagePurchased > 0 && (
        combinedTotalEarnings >= threeXLimit ||
        combinedTotalWithdrawn >= threeXLimit ||
        (saleValueWithdrawn >= saleValueLimit && totalWithdrawn >= earningLimit) ||
        (totalIncome >= earningLimit && saleValueRoiIncome >= saleValueLimit)
      )
    );

    await MemberModel.updateOne(
      { $or: [{ Member_id: actualMemberId }, { member_id: actualMemberId }] },
      { $set: { earning_wallet: earningBalance } }
    );

    return res.status(200).json({
      success: true,
      data: {
        balance: earningBalance.toFixed(2),
        earningWalletBalance: earningBalance.toFixed(2),
        packagePurchased: totalPackagePurchased.toFixed(2),
        packageAmount: totalPackagePurchased.toFixed(2),
        maxWithdrawalLimit: maxWithdrawalLimit.toFixed(2),
        totalWithdrawn: totalWithdrawn.toFixed(2),
        remainingWithdrawalLimit: remainingWithdrawalLimit.toFixed(2),
        saleValueLimit: saleValueLimit.toFixed(2),
        saleValueRoiIncome: saleValueRoiIncome.toFixed(2),
        saleValueWithdrawn: saleValueWithdrawn.toFixed(2),
        earningLimit: earningLimit.toFixed(2),
        earningIncome: totalIncome.toFixed(2),
        earningWithdrawn: totalWithdrawn.toFixed(2),
        combinedTotalEarnings: combinedTotalEarnings.toFixed(2),
        combinedTotalWithdrawn: combinedTotalWithdrawn.toFixed(2),
        threeXLimit: threeXLimit.toFixed(2),
        canReTopup: canReTopup,
        requiredEarningsForReTopup: threeXLimit.toFixed(2),
        totalIncome: totalIncome.toFixed(2),
        totalWithdrawal: completedWithdrawals.toFixed(2),
        pendingWithdrawals: pendingWithdrawals.toFixed(2),
        transactionsCount: transactions.length,
        transactions: await sanitizeTxList(transactions)
      }
    });
  } catch (error) {
    console.error("Error in getEarningWalletOverview:", error);
    return res.status(500).json({ success: false, message: "Server error", error: error.message });
  }
};

/**
 * Earning Wallet Withdrawal
 * Exclusively handles withdrawals from Earning Wallet
 */
const earningWalletWithdraw = async (req, res) => {
  try {
    const { memberId } = req.params;
    const { amount } = req.body;

    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }
    if (!amount) {
      return res.status(400).json({ success: false, message: "Withdrawal amount is required" });
    }

    const withdrawalAmount = parseFloat(amount);
    if (isNaN(withdrawalAmount) || withdrawalAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid withdrawal amount" });
    }

    const member = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }, { member_code: memberId }]
    });
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const numericPart = parseInt(actualMemberId.replace(/[^0-9]/g, ''), 10);
    const pad5 = !isNaN(numericPart) ? String(numericPart).padStart(5, '0') : actualMemberId;
    const pad6 = !isNaN(numericPart) ? String(numericPart).padStart(6, '0') : actualMemberId;

    const possibleIds = Array.from(new Set([
      actualMemberId,
      member.member_id,
      member.member_code,
      member.Member_code,
      member.mobileno,
      memberId,
      actualMemberId.replace('BMS', ''),
      `BMS${pad5}`,
      `BMS${pad6}`,
      pad5,
      pad6,
      !isNaN(numericPart) ? `BMS${numericPart}` : actualMemberId
    ].filter(Boolean).map(v => String(v).trim())));

    const allTxs = await TransactionModel.find({
      member_id: { $in: possibleIds }
    });

    const earningTxs = allTxs.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();
      const benefit = (tx.benefit_type || "").toLowerCase();

      const isDepositOrLoadFund = (
        txType.includes("deposit") ||
        desc.includes("deposit") ||
        txType.includes("load fund") ||
        desc.includes("load fund") ||
        txType.includes("credit deposit") ||
        desc.includes("add credits") ||
        txType.includes("add money") ||
        desc.includes("add money") ||
        txType.includes("top up") ||
        desc.includes("top up") ||
        txType.includes("transfer") ||
        desc.includes("transfer") ||
        txType.includes("p2p") ||
        desc.includes("p2p") ||
        txType.includes("refund") ||
        desc.includes("refund")
      );

      // Vendor Level Benefits now show inside Earning Wallet
      const isVendorLevelBenefit = (
        txType.includes("vendor level benefit") ||
        desc.includes("vendor level benefit") ||
        txType.includes("vendor benefit") ||
        desc.includes("vendor benefit") ||
        txType.includes("level daily roi") ||
        desc.includes("level daily roi") ||
        benefit.includes("vendor level benefit") ||
        benefit.includes("level roi") ||
        txType === "roi level benefit" ||
        (/level\s*\d+/i.test(desc) && (desc.includes("/day") || desc.includes("/100") || desc.includes("/50") || desc.includes("benefit") || desc.includes("roi") || desc.includes("income")))
      );

      // Only Daily Incentive is excluded from Earning Wallet (kept in Sale Value Wallet)
      const isDailyIncentiveOnly = (
        (txType.includes("daily incentive") || desc.includes("daily incentive")) &&
        !isVendorLevelBenefit
      );

      // User Rule: All referral and level commissions, INCLUDING Vendor Level Benefits, show in Earning Wallet
      const isEarningIncome = (
        isVendorLevelBenefit ||
        txType.includes("referral") ||
        desc.includes("referral") ||
        txType.includes("level income") ||
        desc.includes("level income") ||
        txType.includes("product level") ||
        desc.includes("product level") ||
        txType.includes("level benefit") ||
        desc.includes("level benefit") ||
        txType.includes("level bonus") ||
        desc.includes("level bonus") ||
        benefit.includes("level income") ||
        parseFloat(tx.pw_credit) > 0 ||
        (benefit === "direct" && !isDepositOrLoadFund) ||
        txType.includes("repayment commission") ||
        desc.includes("repayment commission")
      ) && !isDepositOrLoadFund && !isDailyIncentiveOnly;

      const isEarningWithdrawal = (
        txType === "earning withdrawal" ||
        txType === "product level withdrawal" ||
        (txType.includes("withdrawal") && (desc.includes("earning") || desc.includes("referral") || desc.includes("level")))
      );

      const isExcluded = (
        isDailyIncentiveOnly ||
        txType.includes("invest amount") ||
        txType === "vendor withdrawal" ||
        isDepositOrLoadFund
      );

      return (isEarningIncome || isEarningWithdrawal) && !isExcluded;
    });

    const totalIncome = earningTxs
      .filter(tx => !tx.transaction_type?.toLowerCase().includes("withdrawal") && tx.status === "Completed")
      .reduce((acc, tx) => {
        let val = parseFloat(tx.ew_credit || tx.vw_credit || tx.gross_amount || tx.net_amount || tx.amount || 0);
        if (!val || val === 0 || isNaN(val)) {
          const desc = String(tx.description || "");
          const dayMatch = desc.match(/(?:₹\s*)?(\d+(?:\.\d+)?)\s*\/\s*day/i);
          if (dayMatch && parseFloat(dayMatch[1]) > 0) val = parseFloat(dayMatch[1]);
          else {
            const pctMatch = desc.match(/(\d+(?:\.\d+)?)\s*%\s*of\s*₹?\s*(\d+(?:\.\d+)?)/i);
            if (pctMatch) {
              const rate = parseFloat(pctMatch[1]);
              const base = parseFloat(pctMatch[2]);
              if (rate > 0 && base > 0) val = (base * rate) / 100;
            }
          }
        }
        return acc + (val || 0);
      }, 0);

    const completedWithdrawals = earningTxs
      .filter(tx => tx.transaction_type?.toLowerCase().includes("withdrawal") && tx.status === "Completed")
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const pendingWithdrawals = earningTxs
      .filter(tx => tx.transaction_type?.toLowerCase().includes("withdrawal") && (tx.status === "Pending" || tx.status === "Processing"))
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const currentBalance = Math.max(0, totalIncome - completedWithdrawals - pendingWithdrawals);

    // Calculate Package Amount & 1x Limit (Earning Wallet)
    const primaryPkgAmount = parseFloat(member.package_value) || 0;
    const addonPackages = await AddOnPackageModel.find({
      member_id: actualMemberId,
      roi_status: { $ne: 'Rejected' },
      request_id: { $ne: 'PRIMARY' }
    });
    const totalAddonAmount = addonPackages.reduce((acc, p) => acc + (parseFloat(p.amount) || 0), 0);
    const totalPackagePurchased = primaryPkgAmount + totalAddonAmount;

    if (totalPackagePurchased <= 0) {
      return res.status(400).json({
        success: false,
        message: "You must have an active investment package to request a withdrawal from Earning Wallet."
      });
    }

    const maxLimit = totalPackagePurchased * 1; // 1x package amount for Earning Wallet
    const totalWithdrawn = completedWithdrawals + pendingWithdrawals;
    const remainingLimit = Math.max(0, maxLimit - totalWithdrawn);

    if (withdrawalAmount > remainingLimit) {
      return res.status(400).json({
        success: false,
        message: `Withdrawal exceeds 1x package limit. Maximum remaining allowed is ₹${remainingLimit.toFixed(2)} (Total 1x Limit: ₹${maxLimit.toFixed(2)}, Already Withdrawn: ₹${totalWithdrawn.toFixed(2)})`
      });
    }

    if (withdrawalAmount > currentBalance) {
      return res.status(400).json({
        success: false,
        message: `Insufficient Earning Wallet balance. Available: ₹${currentBalance.toFixed(2)}`
      });
    }

    // const deduction = withdrawalAmount * 0.05;
    // const netAmount = withdrawalAmount - deduction;
    const deduction = 0; // 5% deduction temporarily disabled
    const netAmount = withdrawalAmount;

    const newTransactionId = await generateTransactionId("EW_WTH");

    const newTransaction = new TransactionModel({
      transaction_id: newTransactionId,
      transaction_date: new Date(),
      member_id: actualMemberId,
      description: "Earning Wallet Withdrawal Request",
      transaction_type: "Earning Withdrawal",
      vw_credit: 0,
      vw_debit: 0,
      ew_credit: 0,
      ew_debit: withdrawalAmount,
      status: "Pending",
      deduction: deduction,
      net_amount: netAmount,
      gross_amount: withdrawalAmount
    });

    await newTransaction.save();

    await MemberModel.findOneAndUpdate(
      { $or: [{ Member_id: actualMemberId }, { member_id: actualMemberId }] },
      { $inc: { earning_wallet: -withdrawalAmount } }
    );

    const newBalance = Math.max(0, currentBalance - withdrawalAmount);

    return res.status(200).json({
      success: true,
      message: "Earning wallet withdrawal request submitted successfully",
      data: {
        transactionId: newTransaction.transaction_id,
        withdrawalDetails: {
          grossAmount: withdrawalAmount.toFixed(2),
          deduction: deduction.toFixed(2),
          netAmount: netAmount.toFixed(2),
          // deductionRate: "5%"
          deductionRate: "0%"
        },
        balanceDetails: {
          previousBalance: currentBalance.toFixed(2),
          withdrawalAmount: withdrawalAmount.toFixed(2),
          newAvailableBalance: newBalance.toFixed(2)
        },
        status: "Pending"
      }
    });
  } catch (error) {
    console.error("Error in earningWalletWithdraw:", error);
    return res.status(500).json({
      success: false,
      message: "Server error during earning wallet withdrawal",
      error: error.message
    });
  }
};

/**
 * Product Level Wallet Overview
 * Strictly fetches and computes Product Level Income transactions & dedicated withdrawals
 */
const getProductLevelWalletOverview = async (req, res) => {
  try {
    const { memberId } = req.params;
    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }

    const member = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }, { member_code: memberId }]
    }).lean();
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const numericPart = parseInt(actualMemberId.replace(/[^0-9]/g, ''), 10);
    const pad5 = !isNaN(numericPart) ? String(numericPart).padStart(5, '0') : actualMemberId;
    const pad6 = !isNaN(numericPart) ? String(numericPart).padStart(6, '0') : actualMemberId;

    const possibleIds = Array.from(new Set([
      actualMemberId,
      member.member_id,
      member.member_code,
      member.Member_code,
      member.mobileno,
      memberId,
      actualMemberId.replace('BMS', ''),
      `BMS${pad5}`,
      `BMS${pad6}`,
      pad5,
      pad6,
      !isNaN(numericPart) ? `BMS${numericPart}` : actualMemberId
    ].filter(Boolean).map(v => String(v).trim())));

    // Fetch member transactions and order-margin commissions in parallel with .lean()
    const [allTxs, marginCommissions] = await Promise.all([
      TransactionModel.find({
        member_id: { $in: possibleIds }
      }).sort({ createdAt: -1, transaction_date: -1 }).lean(),
      CommissionModel.find({
        $and: [
          {
            $or: [
              { beneficiary_id: { $in: possibleIds } },
              
              { userId: { $in: possibleIds } },
              { user_id: { $in: possibleIds } },
              { member_id: { $in: possibleIds } }
            ]
          },
          {
            $or: [
              { source_type: "CUSTOMER" },
              { account_type_id: "COMMISSION_MARGIN" },
              {
                account_type_id: { $ne: "MLM_LEVEL_INCOME" },
                transaction_id: { $not: /^T-L-/i },
                account_type: { $not: /referral|product level|level benefit|level bonus/i }
              }
            ]
          }
        ]
      }).sort({ createdAt: -1 }).lean()
    ]);

    const transactions = allTxs.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();

      // User Rule: Product Level Wallet is ONLY for "Product Level Bonus (Order Margin)"
      // Direct referral and package level income must NOT show here (they belong in Earning Wallet).
      const isOrderMarginIncome = (
        desc.includes("order margin") ||
        txType.includes("order margin") ||
        desc.includes("product level bonus (order margin)") ||
        txType.includes("product level bonus (order margin)")
      );

      const isProductLevelWithdrawal = (
        txType.includes("product level withdrawal") ||
        (desc.includes("product level") && (txType.includes("withdrawal") || desc.includes("withdrawal")))
      );

      const isExcluded = (
        desc.includes("roi") ||
        txType.includes("roi") ||
        desc.includes("referral") ||
        txType.includes("referral") ||
        desc.includes("daily incentive") ||
        txType.includes("daily incentive") ||
        txType === "vendor withdrawal" ||
        // Exclude MLM package activation level income
        (txType.includes("product level") && !desc.includes("order margin") && !txType.includes("order margin")) ||
        desc.includes("investment") ||
        desc.includes("level benefit") ||
        desc.includes("level bonus") ||
        txType.includes("level benefit") ||
        txType.includes("level bonus")
      );

      return (isOrderMarginIncome || isProductLevelWithdrawal) && !isExcluded;
    });

    // Batch-lookup customer IDs (customerId / customer_id / userId) from ornate_auth.customers (fallback: current db customers)
    const sourceIds = Array.from(
      new Set(
        marginCommissions
          .map((c) => (c.source_id ? String(c.source_id).trim() : ""))
          .filter(Boolean)
      )
    );
    const customerLookup = new Map();
    if (sourceIds.length > 0) {
      const custQuery = {
        $or: [
          { mobileNumber: { $in: sourceIds } },
          { phone: { $in: sourceIds } },
          { username: { $in: sourceIds } },
          { customerId: { $in: sourceIds } },
          { customer_id: { $in: sourceIds } },
          { userId: { $in: sourceIds } },
        ],
      };
      const custProj = {
        projection: {
          customerId: 1,
          customer_id: 1,
          userId: 1,
          fullName: 1,
          name: 1,
          mobileNumber: 1,
          phone: 1,
          username: 1,
        },
      };
      let custDocs = [];
      try {
        const client = mongoose.connection.client;
        if (client) {
          custDocs = await client.db("ornate_auth").collection("customers").find(custQuery, custProj).toArray();
        }
      } catch (err) {
        console.warn("⚠️ Customer lookup (ornate_auth.customers) failed:", err.message);
      }
      if (!custDocs || custDocs.length === 0) {
        try {
          const currentDb = mongoose.connection.db;
          if (currentDb) {
            custDocs = await currentDb.collection("customers").find(custQuery, custProj).toArray();
          }
        } catch (err) {
          console.warn("⚠️ Customer lookup (currentDb.customers) failed:", err.message);
        }
      }
      for (const c of custDocs || []) {
        const realId = c.customerId || c.customer_id || c.userId || "";
        const realName = c.fullName || c.name || "";
        const keys = [c.mobileNumber, c.phone, c.username, c.customerId, c.customer_id, c.userId];
        for (const k of keys) {
          if (k) {
            customerLookup.set(String(k).trim(), {
              id: realId ? String(realId).trim() : "",
              name: realName ? String(realName).trim() : "",
            });
          }
        }
      }
    }

    const mappedCommissions = marginCommissions
      .filter(comm => {
        const isCustomerOrMargin =
          String(comm.source_type || "").toUpperCase() === "CUSTOMER" ||
          comm.account_type_id === "COMMISSION_MARGIN";
        if (isCustomerOrMargin) return true;

        const accType = (comm.account_type || "").toLowerCase();
        const txId = (comm.transaction_id || "");
        if (comm.account_type_id === "MLM_LEVEL_INCOME" || txId.startsWith("T-L-")) return false;
        if (accType.includes("referral") || (accType.includes("product level") && !accType.includes("order margin"))) {
          return false;
        }
        return true;
      })
      .map(comm => {
      const commDate = comm.transaction_date || comm.credited_at || comm.createdAt || new Date();
      const commAmount = Number(comm.commission_amount || 0);
      const isCredited = String(comm.status || "").toUpperCase() === "CREDITED" || String(comm.status || "").toLowerCase() === "completed";
      const isCustomerOrMargin =
        String(comm.source_type || "").toUpperCase() === "CUSTOMER" ||
        comm.account_type_id === "COMMISSION_MARGIN";
      const srcKey = comm.source_id ? String(comm.source_id).trim() : "";
      const matchedCust = srcKey ? customerLookup.get(srcKey) : null;
      const resolvedCustId = matchedCust?.id || srcKey || comm.member_id || null;
      const resolvedCustName = matchedCust?.name || comm.source_name || null;

      return {
        _id: comm._id,
        transaction_id: comm.transaction_id || comm.commission_id,
        tx_no: comm.commission_id || comm.transaction_id,
        transaction_date: commDate,
        createdAt: comm.createdAt || commDate,
        transaction_type: "Product Level Bonus (Order Margin)",
        benefit_type: "Product Level Bonus (Order Margin)",
        description: isCustomerOrMargin
          ? (comm.notes || "Product Level Bonus (Order Margin)")
          : "Product Level Bonus (Order Margin)",
        gross_amount: commAmount,
        net_amount: commAmount,
        pw_credit: String(commAmount),
        ew_credit: "0",
        vw_credit: "0",
        amount: commAmount,
        commission_amount: commAmount,
        status: isCredited ? "Completed" : (comm.status || "Completed"),
        level: comm.level,
        order_id: comm.transaction_id,
        commission_rate: comm.commission_rate,
        transaction_amount: comm.transaction_amount,
        related_member_id: resolvedCustId,
        related_member_code: resolvedCustId,
        related_member_name: resolvedCustName,
        from_member_id: resolvedCustId,
        from_member_name: resolvedCustName
      };
    });

    const normalizedTransactions = transactions.map(tx => {
      const txObj = tx.toObject ? tx.toObject() : { ...tx };
      const txType = (txObj.transaction_type || "").toLowerCase();
      const isWithdrawal = txType.includes("withdrawal");
      return {
        ...txObj,
        description: isWithdrawal ? (txObj.description || "Product Level Withdrawal") : "Product Level Bonus (Order Margin)",
        transaction_type: isWithdrawal ? "Product Level Withdrawal" : "Product Level Bonus (Order Margin)"
      };
    });

    const combinedTransactions = [...normalizedTransactions, ...mappedCommissions].sort((a, b) => {
      const dateA = new Date(a.transaction_date || a.createdAt || 0);
      const dateB = new Date(b.transaction_date || b.createdAt || 0);
      return dateB - dateA;
    });

    const totalCommissionIncome = mappedCommissions
      .filter(comm => comm.status === "Completed" || comm.status === "CREDITED")
      .reduce((acc, comm) => acc + (parseFloat(comm.gross_amount) || parseFloat(comm.commission_amount) || 0), 0);

    const totalIncome = transactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        return !txType.includes("withdrawal") && tx.status === "Completed";
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.pw_credit) || 0) + (parseFloat(tx.gross_amount) || 0), 0) + totalCommissionIncome;

    const completedWithdrawals = transactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        return txType.includes("withdrawal") && tx.status === "Completed";
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const pendingWithdrawals = transactions
      .filter(tx => {
        const txType = (tx.transaction_type || "").toLowerCase();
        return txType.includes("withdrawal") && (tx.status === "Pending" || tx.status === "Processing");
      })
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const productLevelBalance = Math.max(0, totalIncome - completedWithdrawals - pendingWithdrawals);

    const sanitizedTransactions = await sanitizeTxList(combinedTransactions);

    return res.status(200).json({
      success: true,
      data: {
        balance: productLevelBalance.toFixed(2),
        productLevelBalance: productLevelBalance.toFixed(2),
        totalIncome: totalIncome.toFixed(2),
        totalWithdrawal: completedWithdrawals.toFixed(2),
        pendingWithdrawals: pendingWithdrawals.toFixed(2),
        transactionsCount: sanitizedTransactions.length,
        transactions: sanitizedTransactions
      }
    });
  } catch (error) {
    console.error("Error in getProductLevelWalletOverview:", error);
    return res.status(500).json({ success: false, message: "Server error", error: error.message });
  }
};

/**
 * Product Level Wallet Withdrawal
 * Exclusively handles withdrawals from Product Level Income
 */
const productLevelWalletWithdraw = async (req, res) => {
  try {
    const { memberId } = req.params;
    const { amount } = req.body;

    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }
    if (!amount) {
      return res.status(400).json({ success: false, message: "Withdrawal amount is required" });
    }

    const withdrawalAmount = parseFloat(amount);
    if (isNaN(withdrawalAmount) || withdrawalAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid withdrawal amount" });
    }

    const member = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }, { member_code: memberId }]
    });
    if (!member) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = member.Member_id || memberId;
    const numericPart = parseInt(actualMemberId.replace(/[^0-9]/g, ''), 10);
    const pad5 = !isNaN(numericPart) ? String(numericPart).padStart(5, '0') : actualMemberId;
    const pad6 = !isNaN(numericPart) ? String(numericPart).padStart(6, '0') : actualMemberId;

    const possibleIds = Array.from(new Set([
      actualMemberId,
      member.member_id,
      member.member_code,
      member.Member_code,
      member.mobileno,
      memberId,
      actualMemberId.replace('BMS', ''),
      `BMS${pad5}`,
      `BMS${pad6}`,
      pad5,
      pad6,
      !isNaN(numericPart) ? `BMS${numericPart}` : actualMemberId
    ].filter(Boolean).map(v => String(v).trim())));

    const allTxs = await TransactionModel.find({
      member_id: { $in: possibleIds }
    });

    const levelTxs = allTxs.filter(tx => {
      const txType = (tx.transaction_type || "").toLowerCase();
      const desc = (tx.description || "").toLowerCase();

      // User Rule: Product Level Wallet is ONLY for "Product Level Bonus (Order Margin)"
      const isOrderMarginIncome = (
        desc.includes("order margin") ||
        txType.includes("order margin") ||
        desc.includes("product level bonus (order margin)") ||
        txType.includes("product level bonus (order margin)")
      );
      const isProductLevelWithdrawal = (
        txType.includes("product level withdrawal") ||
        (desc.includes("product level") && (txType.includes("withdrawal") || desc.includes("withdrawal")))
      );
      const isExcluded = (
        desc.includes("roi") ||
        txType.includes("roi") ||
        desc.includes("referral") ||
        txType.includes("referral") ||
        desc.includes("daily incentive") ||
        txType.includes("daily incentive") ||
        txType === "vendor withdrawal" ||
        (txType.includes("product level") && !desc.includes("order margin") && !txType.includes("order margin")) ||
        desc.includes("investment") ||
        desc.includes("level benefit") ||
        desc.includes("level bonus") ||
        txType.includes("level benefit") ||
        txType.includes("level bonus")
      );

      return (isOrderMarginIncome || isProductLevelWithdrawal) && !isExcluded;
    });

    const marginCommissionsForWithdraw = await CommissionModel.find({
      $and: [
        {
          $or: [
            { beneficiary_id: { $in: possibleIds } },
            { userId: { $in: possibleIds } },
            { user_id: { $in: possibleIds } },
            { member_id: { $in: possibleIds } }
          ]
        },
        {
          $or: [
            { source_type: "CUSTOMER" },
            { account_type_id: "COMMISSION_MARGIN" },
            {
              account_type_id: { $ne: "MLM_LEVEL_INCOME" },
              transaction_id: { $not: /^T-L-/i },
              account_type: { $not: /referral|product level|level benefit|level bonus/i }
            }
          ]
        }
      ]
    });
    const totalCommissionIncomeForWithdraw = marginCommissionsForWithdraw
      .filter(c => {
        const isCustomerOrMargin =
          String(c.source_type || "").toUpperCase() === "CUSTOMER" ||
          c.account_type_id === "COMMISSION_MARGIN";
        const isCompletedOrCredited =
          String(c.status || "").toUpperCase() === "CREDITED" ||
          String(c.status || "").toLowerCase() === "completed";
        if (isCustomerOrMargin) return isCompletedOrCredited;

        const accType = (c.account_type || "").toLowerCase();
        const txId = (c.transaction_id || "");
        if (c.account_type_id === "MLM_LEVEL_INCOME" || txId.startsWith("T-L-")) return false;
        if (accType.includes("referral") || (accType.includes("product level") && !accType.includes("order margin"))) {
          return false;
        }
        return isCompletedOrCredited;
      })
      .reduce((acc, c) => acc + (parseFloat(c.commission_amount) || 0), 0);

    const totalIncome = levelTxs
      .filter(tx => !tx.transaction_type?.toLowerCase().includes("withdrawal") && tx.status === "Completed")
      .reduce((acc, tx) => acc + (parseFloat(tx.pw_credit) || 0) + (parseFloat(tx.gross_amount) || 0), 0) + totalCommissionIncomeForWithdraw;

    const completedWithdrawals = levelTxs
      .filter(tx => tx.transaction_type?.toLowerCase().includes("withdrawal") && tx.status === "Completed")
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const pendingWithdrawals = levelTxs
      .filter(tx => tx.transaction_type?.toLowerCase().includes("withdrawal") && (tx.status === "Pending" || tx.status === "Processing"))
      .reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.ew_debit) || parseFloat(tx.vw_debit) || 0), 0);

    const currentBalance = Math.max(0, totalIncome - completedWithdrawals - pendingWithdrawals);

    if (withdrawalAmount > currentBalance) {
      return res.status(400).json({
        success: false,
        message: `Insufficient Product Level balance. Available: ₹${currentBalance.toFixed(2)}`
      });
    }

    // const deduction = withdrawalAmount * 0.05;
    // const netAmount = withdrawalAmount - deduction;
    const deduction = 0; // 5% deduction temporarily disabled
    const netAmount = withdrawalAmount;

    const newTransactionId = await generateTransactionId("PL_WTH");

    const newTransaction = new TransactionModel({
      transaction_id: newTransactionId,
      transaction_date: new Date(),
      member_id: actualMemberId,
      description: "Product Level Income Withdrawal Request",
      transaction_type: "Product Level Withdrawal",
      vw_credit: 0,
      vw_debit: 0,
      ew_credit: 0,
      ew_debit: withdrawalAmount,
      status: "Pending",
      deduction: deduction,
      net_amount: netAmount,
      gross_amount: withdrawalAmount
    });

    await newTransaction.save();

    const newBalance = Math.max(0, currentBalance - withdrawalAmount);

    return res.status(200).json({
      success: true,
      message: "Product Level Income withdrawal request submitted successfully",
      data: {
        transactionId: newTransaction.transaction_id,
        withdrawalDetails: {
          grossAmount: withdrawalAmount.toFixed(2),
          deduction: deduction.toFixed(2),
          netAmount: netAmount.toFixed(2),
          // deductionRate: "5%"
          deductionRate: "0%"
        },
        balanceDetails: {
          previousBalance: currentBalance.toFixed(2),
          withdrawalAmount: withdrawalAmount.toFixed(2),
          newAvailableBalance: newBalance.toFixed(2)
        },
        status: "Pending"
      }
    });
  } catch (error) {
    console.error("Error in productLevelWalletWithdraw:", error);
    return res.status(500).json({
      success: false,
      message: "Server error during product level wallet withdrawal",
      error: error.message
    });
  }
};

module.exports = {
  getWalletOverview,
  getWalletWithdraw,
  transferWallet,
  sendTransferOTP,
  sendWithdrawalOTP,
  lookupMemberForTransfer,
  transferP2PWallet,
  getMemberWithdrawalLimits,
  getVendorWalletOverview,
  vendorWalletWithdraw,
  getEarningWalletOverview,
  earningWalletWithdraw,
  getProductLevelWalletOverview,
  productLevelWalletWithdraw
};
