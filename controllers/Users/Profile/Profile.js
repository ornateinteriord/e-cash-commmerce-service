const MemberModel = require("../../../models/Users/Member");
const mongoose = require("mongoose");
const moment = require("moment");
const AdminModel = require("../../../models/Admin/Admin");
const TransactionModel = require("../../../models/Transaction/Transaction");
const PayoutModel = require("../../../models/Payout/Payout");
const { triggerMLMCommissions, executeActivationMLM } = require("../Payout/PayoutController");
const { processMemberROI } = require("../roiService/roiService");
const AddOnPackageModel = require("../../../models/Packages/AddOnPackage");

const getMemberDetails = async (req, res) => {
  try {
    const requestedParam = req.params.id || req.params.memberId;
    let foundUser = null;

    // 1. If a specific member was requested in URL params (e.g. /user/member/9100000000)
    if (requestedParam && requestedParam !== "undefined" && requestedParam !== "null") {
      const orConditions = [
        { Member_id: requestedParam },
        { member_id: requestedParam },
        { mobileno: requestedParam },
        { contactno: requestedParam },
        { member_code: requestedParam }
      ];
      if (mongoose.Types.ObjectId.isValid(requestedParam)) {
        orConditions.unshift({ _id: requestedParam });
      }
      foundUser = await MemberModel.findOne({ $or: orConditions });
      if (!foundUser && mongoose.Types.ObjectId.isValid(requestedParam)) {
        foundUser = await AdminModel.findById(requestedParam);
      }
    }

    // 2. If not found by param or param was not supplied, use token user
    if (!foundUser && req.user?.id) {
      if (mongoose.Types.ObjectId.isValid(req.user.id)) {
        foundUser = await MemberModel.findById(req.user.id) || await AdminModel.findById(req.user.id);
      }
      if (!foundUser && req.user?.memberId) {
        foundUser = await MemberModel.findOne({
          $or: [
            { Member_id: req.user.memberId },
            { member_id: req.user.memberId },
            { mobileno: req.user.memberId }
          ]
        });
      }
    }

    if (!foundUser) {
      return res.status(404).json({
        success: false,
        message: "User not found"
      });
    }

    // If an Admin account itself was fetched (and no specific member param was requested)
    if (foundUser instanceof AdminModel && (!requestedParam || requestedParam === String(foundUser._id))) {
      const [rawMembers, addonGroups] = await Promise.all([
        MemberModel.find({}).sort({ createdAt: -1 }).lean(),
        AddOnPackageModel.aggregate([
          {
            $group: {
              _id: "$member_id",
              addons: { $push: { package_id: "$package_id", amount: "$amount" } },
              addonSum: { $sum: "$amount" }
            }
          }
        ])
      ]);

      const addonMap = new Map();
      for (const g of addonGroups) {
        if (g._id) addonMap.set(String(g._id), g);
      }

      const members = rawMembers.map((m) => {
        const addonInfo = addonMap.get(String(m.Member_id || ""));
        const addons = addonInfo ? addonInfo.addons : [];
        const addonSum = addonInfo ? Number(addonInfo.addonSum || 0) : 0;
        return {
          ...m,
          addons,
          total_package_value: Number(m.package_value || 0) + addonSum,
          level: m.level ?? 0
        };
      });

      return res.status(200).json({
        success: true,
        data: foundUser,
        members
      });
    }

    // For regular members - get actual registration counts from database
    // For regular members - get actual registration counts from database
    const possibleSponsorIds = [
      foundUser.Member_id,
      foundUser.member_id,
      foundUser.mobileno,
      foundUser.contactno,
      foundUser.member_code
    ].filter(Boolean);

    const memberIdVal = foundUser.Member_id || foundUser.member_id;
    const hasPrimaryInvestment = (Number(foundUser.package_value) || 0) > 0;

    // Run independent counts and package/transaction lookups in parallel
    const [directDbCount, totalTeamCount, addonPackages, completedTxs] = await Promise.all([
      MemberModel.countDocuments({
        $or: [
          { introducer: { $in: possibleSponsorIds } },
          { sponsor_id: { $in: possibleSponsorIds } },
          { Sponsor_code: { $in: possibleSponsorIds } }
        ]
      }),
      MemberModel.countDocuments({
        $or: [
          { introducer_hierarchy: { $in: possibleSponsorIds } },
          { referral_path: { $regex: foundUser.Member_id || foundUser.member_id, $options: 'i' } }
        ]
      }),
      AddOnPackageModel.find({ member_id: memberIdVal, request_id: { $ne: 'PRIMARY' } })
        .select("amount")
        .lean(),
      TransactionModel.find({ member_id: memberIdVal, status: "Completed" })
        .select("transaction_type description benefit_type ew_credit uw_credit fd_credit pw_credit tw_credit gross_amount net_amount")
        .lean()
    ]);

    const directArrayCount = Array.isArray(foundUser.direct_referrals) ? foundUser.direct_referrals.length : 0;
    const directCount = Math.max(directDbCount, directArrayCount);
    const indirectCount = Math.max(0, totalTeamCount - directCount);

    // Calculate level: strictly equals the number of direct referrals (up to 20)
    const calculatedLevel = Math.min(20, Math.max(0, directCount));
    if (foundUser.level !== calculatedLevel) {
      foundUser.level = calculatedLevel;
      await MemberModel.updateOne({ _id: foundUser._id }, { $set: { level: calculatedLevel } });
    }

    if (!foundUser.qr_code && (foundUser.Member_id || foundUser.member_id)) {
      foundUser.qr_code = `BMS-P2P:${foundUser.Member_id || foundUser.member_id}`;
      await foundUser.save();
    }

    if (!foundUser.member_code && foundUser instanceof MemberModel) {
      const prefix = "56";
      let code;
      let exists = true;

      while (exists) {
        const randomFourDigits = Math.floor(1000 + Math.random() * 9000);
        code = prefix + randomFourDigits;

        const existing = await MemberModel.exists({
          $or: [
            { member_code: code },
            { Member_id: code }
          ]
        });
        if (!existing) {
          exists = false;
        }
      }

      foundUser.member_code = code;
      await foundUser.save();
    }

    const idStr = String(foundUser.Member_id || foundUser.member_id || '1');
    let numericPart = idStr.replace(/\D/g, '');
    if (!numericPart) {
      let seed = 5381;
      for (let i = 0; i < idStr.length; i++) {
        seed = (seed * 33) ^ idStr.charCodeAt(i);
      }
      numericPart = String(Math.abs(seed));
    }
    const last6 = numericPart.padStart(6, '0').slice(-6);
    const virtual_card_number = ('4638292644' + last6).replace(/(.{4})/g, '$1 ').trim();
    const memberCodeFormatted = foundUser.member_code || '562010';

    // Compute investment status
    const totalAddonAmount = addonPackages.reduce((acc, pkg) => acc + (pkg.amount || 0), 0);
    const totalPackages = (Number(foundUser.package_value) || 0) + totalAddonAmount;
    const hasInvestment = hasPrimaryInvestment || totalPackages > 0;

    let totalEarnings = 0;
    if (hasInvestment) {
      const levelBenefits = completedTxs.filter(tx => {
        const txType = tx.transaction_type?.toLowerCase() || "";
        const desc = tx.description?.toLowerCase() || "";
        return (txType.includes("level benefit") || txType.includes("level bonus") || tx.benefit_type?.toLowerCase().includes("level income")) &&
          !txType.includes("roi") && !desc.includes("roi") && !txType.includes("referral") && !desc.includes("referral");
      }).reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);
      const roiLevelBenefits = completedTxs.filter(tx => tx.transaction_type === "ROI Level Benefit").reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);
      const directBenefits = completedTxs.filter(tx => {
        const txType = tx.transaction_type?.toLowerCase() || "";
        const desc = tx.description?.toLowerCase() || "";
        return txType === "direct benefits" || desc === "direct benefits" || txType.includes("referral") || desc.includes("referral");
      }).reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);
      const repaymentCommission = completedTxs.filter(tx => (tx.transaction_type?.toLowerCase().includes("repayment commission") || tx.description?.toLowerCase().includes("repayment commission"))).reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0), 0);
      const roiBenefits = completedTxs.filter(tx => tx.transaction_type === "ROI Payout").reduce((acc, tx) => acc + (parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.uw_credit) || 0) + (parseFloat(tx.fd_credit) || 0) + (parseFloat(tx.pw_credit) || 0), 0);
      const singleLineIncome = completedTxs.filter(tx => (
        tx.transaction_type === "Daily Incentive" ||
        tx.transaction_type === "Single Line Income" ||
        tx.transaction_type === "Single Level Income" ||
        tx.transaction_type === "Single Leg Income" ||
        tx.transaction_type === "ROI Payout" ||
        tx.description?.toLowerCase().includes("daily incentive")
      )).reduce((acc, tx) => acc + (parseFloat(tx.gross_amount) || parseFloat(tx.net_amount) || ((parseFloat(tx.ew_credit) || 0) + (parseFloat(tx.tw_credit) || 0)) || parseFloat(tx.ew_credit) || 0), 0);

      totalEarnings = levelBenefits + roiLevelBenefits + directBenefits + repaymentCommission + roiBenefits + singleLineIncome;
    }
    const canReinvest = true; // Vendors can load funds and re-invest freely anytime

    // Build structured kyc_details for client consumers
    const kycDetails = {
      accountName: foundUser.accountName || foundUser.Name || foundUser.name || '',
      account_number: foundUser.account_number || '',
      ifsc_code: foundUser.ifsc_code || '',
      bank_name: foundUser.bank_name || '',
      upi_id: foundUser.upi_id || '',
      panImage: foundUser.panImage || null,
      aadhaarImage: foundUser.aadhaarImage || null,
      profileImage: foundUser.profile_image || foundUser.profileImage || null,
      kycStatus: foundUser.kycStatus || 'PENDING'
    };

    // Add registration data to response
    const responseData = {
      ...foundUser.toObject(),
      account_number: foundUser.account_number || '',
      ifsc_code: foundUser.ifsc_code || '',
      bank_name: foundUser.bank_name || '',
      upi_id: foundUser.upi_id || '',
      accountName: foundUser.accountName || foundUser.Name || foundUser.name || '',
      kyc_details: kycDetails,
      level: calculatedLevel,
      member_code: memberCodeFormatted,
      user_id: memberCodeFormatted,
      reference_id: memberCodeFormatted,
      virtual_card_number,
      qr_code: foundUser.qr_code || `BMS-P2P:${foundUser.Member_id || foundUser.member_id}`,
      token: (foundUser.token !== undefined && foundUser.token !== null) ? Number(foundUser.token) : Number(foundUser.tokens || 0),
      tokens: (foundUser.token !== undefined && foundUser.token !== null) ? Number(foundUser.token) : Number(foundUser.tokens || 0),
      registration_stats: {
        direct: directCount,
        indirect: indirectCount,
        total: totalTeamCount
      },
      totalPackages: totalPackages,
      totalEarnings: totalEarnings,
      hasInvestment: hasInvestment,
      canReTopup: canReinvest,
      canReinvest: canReinvest
    };

    return res.status(200).json({
      success: true,
      hasInvestment: hasInvestment,
      canReTopup: canReinvest,
      canReinvest: canReinvest,
      data: responseData
    });

  } catch (error) {
    console.error("Error fetching User details:", error);
    return res.status(500).json({
      success: false,
      message: "Server error"
    });
  }
};

const activateMemberPackage = async (req, res) => {
  try {
    if (req.user.role !== "ADMIN") {
      return res.status(403).json({ success: false, message: "Access Denied" });
    }

    const { memberId } = req.params;
    const { packageType } = req.body;
    if (!memberId || !packageType) {
      return res.status(400).json({ success: false, message: "Member ID and package type are required" });
    }

    const existingMember = await MemberModel.findOne({
      $or: [{ Member_id: memberId }, { member_id: memberId }]
    });
    if (!existingMember) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const actualMemberId = existingMember.Member_id || existingMember.member_id || memberId;

    // Check if this is a Non-Income package
    const isNonIncome = (
      packageType === "Ecash_25000_NonIncome" ||
      packageType === "PKG-25000-NON-INCOME" ||
      String(packageType).toLowerCase().includes("nonincome") ||
      String(packageType).toLowerCase().includes("non_income") ||
      String(packageType).toLowerCase().includes("non income")
    );

    // Dynamically accept any Ecash / BMS / PKG / direct numeric amount
    let selectedPackage = null;
    if (isNonIncome) {
      selectedPackage = { name: "25000 Package (Non Income)", value: 25000, isNonIncome: true };
    } else if (packageType && (packageType.startsWith("Eshopy_") || packageType.startsWith("Ecash_") || packageType.startsWith("BMS_") || packageType.startsWith("PKG-") || packageType.startsWith("PKG_"))) {
      const amtStr = packageType.replace(/^(Eshopy_|Ecash_|BMS_|PKG-|PKG_)/, "");
      const amt = Number(amtStr);
      if (!isNaN(amt) && amt > 0) {
        selectedPackage = { name: `PKG-${amt}`, value: amt, isNonIncome: false };
      }
    } else if (!isNaN(Number(packageType)) && Number(packageType) > 0) {
      const amt = Number(packageType);
      selectedPackage = { name: `PKG-${amt}`, value: amt, isNonIncome: false };
    }

    if (!selectedPackage || selectedPackage.value <= 0) {
      return res.status(400).json({
        success: false,
        message: "A valid package must be selected to activate a member. Activation without a package is not permitted."
      });
    }

    const activationDate = moment().utcOffset("+05:30").format("YYYY-MM-DD");
    const previousMemberSnapshot = {
      status: existingMember.status,
      spackage: existingMember.spackage,
      package_value: existingMember.package_value,
      upgrade_status: existingMember.upgrade_status,
      Date_of_joining: existingMember.Date_of_joining,
      is_non_income: existingMember.is_non_income,
      roi_status: existingMember.roi_status,
      roi_payout_target: existingMember.roi_payout_target,
      roi_payout_count: existingMember.roi_payout_count,
      roi_daily_amount: existingMember.roi_daily_amount,
      roi_total_paid: existingMember.roi_total_paid,
      roi_start_date: existingMember.roi_start_date,
      roi_last_payout_date: existingMember.roi_last_payout_date,
    };

    // ── Activation WITH Package ──
    const amount = selectedPackage.value;
    console.log(`💎 [Activation] Activating ${actualMemberId} WITH ₹${amount} package (isNonIncome: ${isNonIncome}).`);

    // 1. Update member_tbl basic status & ROI settings
    const updatedMember = await MemberModel.findOneAndUpdate(
      { $or: [{ Member_id: actualMemberId }, { member_id: actualMemberId }] },
      {
        status: "active",
        spackage: selectedPackage.name,
        package_value: amount,
        upgrade_status: "Active", // Activated with package
        Date_of_joining: activationDate,
        is_non_income: isNonIncome,
        roi_status: isNonIncome ? "Completed" : "Active",
        roi_payout_target: isNonIncome ? 0 : 400,
        roi_payout_count: 0,
        roi_daily_amount: isNonIncome ? 0 : Math.round(amount * 0.005 * 100) / 100,
        roi_total_paid: 0,
        roi_start_date: activationDate,
        roi_last_payout_date: null,
      },
      { new: true }
    );

    if (!updatedMember) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    // 2. ✅ CREATE "DAY 0" PAYOUT AND TRANSACTION (₹0 records)
    const targetDays = updatedMember.roi_payout_target || 400;
    const payoutId = Date.now() + Math.floor(Math.random() * 1000);
    const payout = new PayoutModel({
      payout_id: payoutId,
      date: moment().utcOffset("+05:30").toDate(),
      memberId: actualMemberId,
      payout_type: isNonIncome ? "Package Activation (Non Income)" : "ROI (Primary)",
      ref_no: `ACT-P-${actualMemberId}-0`,
      amount: 0,
      count: 0,
      days: targetDays,
      status: "Approved",
      description: isNonIncome ? "25000 Package (Non Income) Activation" : "Primary Package Activation"
    });

    const activationTx = new TransactionModel({
      transaction_id: `ACT-P-TX-${payoutId}`,
      transaction_date: activationDate,
      member_id: actualMemberId,
      Name: updatedMember.Name || updatedMember.name,
      mobileno: updatedMember.mobileno || updatedMember.contactno,
      description: isNonIncome ? `Package Activation – 25000 Package (Non Income)` : `Package Activation – Day 0/${targetDays} (₹${amount} pkg)`,
      transaction_type: isNonIncome ? "Package Activation" : "ROI Payout",
      ew_credit: "0",
      ew_debit: "0",
      status: "Completed",
      benefit_type: isNonIncome ? "Activation" : "ROI",
      reference_no: payout.ref_no
    });

    await Promise.all([payout.save(), activationTx.save()]);

    // 3. For Non-Income package: Update sponsor link only, skip MLM commissions & Level ROI
    if (isNonIncome) {
      try {
        const sponsorCode = updatedMember.Sponsor_code || updatedMember.sponsor_id || existingMember.Sponsor_code || existingMember.sponsor_id;
        if (sponsorCode) {
          const { updateSponsorReferrals } = require("../mlmService/mlmService");
          await updateSponsorReferrals(sponsorCode, actualMemberId);
        }
      } catch (refErr) {
        console.error("⚠️ Sponsor referral link update error:", refErr.message);
      }

      console.log(`ℹ️ [Non-Income Package] 25000 Package (Non Income) activated for ${actualMemberId}. No MLM commissions or Level ROI created.`);

      return res.status(200).json({
        success: true,
        data: {
          ...(updatedMember.toObject ? updatedMember.toObject() : updatedMember),
          commissions: [],
          totalCommission: 0
        },
        commissions: [],
        totalCommission: 0,
        message: "25000 Package (Non Income) activated successfully. No income or ROI will be generated."
      });
    }

    // 4. ✅ Trigger MLM level commissions & Level ROI schedules (retry once, rollback if persistent failure)
    const sponsorCode = updatedMember.Sponsor_code || updatedMember.sponsor_id || existingMember.Sponsor_code || existingMember.sponsor_id;
    let mlmData = null;
    if (sponsorCode) {
      try {
        mlmData = await executeActivationMLM({
          memberId: actualMemberId,
          sponsorCode,
          skipReferralUpdate: false
        });
      } catch (firstMlmErr) {
        console.warn("⚠️ First MLM activation attempt failed, retrying cleanly:", firstMlmErr.message);
        try {
          mlmData = await executeActivationMLM({
            memberId: actualMemberId,
            sponsorCode,
            skipReferralUpdate: true
          });
        } catch (retryMlmErr) {
          console.error("❌ MLM Error during activation (rollback triggered):", retryMlmErr);
          await Promise.allSettled([
            MemberModel.findOneAndUpdate(
              { $or: [{ Member_id: actualMemberId }, { member_id: actualMemberId }] },
              { $set: previousMemberSnapshot }
            ),
            PayoutModel.deleteOne({ _id: payout._id }),
            TransactionModel.deleteOne({ _id: activationTx._id })
          ]);
          return res.status(retryMlmErr.statusCode || 500).json({
            success: false,
            message: "Package activation was rolled back because referral commission / Level ROI setup failed. Please try again.",
            error: retryMlmErr.message
          });
        }
      }
    }

    const commissions = mlmData?.commissions || [];
    const totalCommission = mlmData?.totalCommission || 0;

    return res.status(200).json({
      success: true,
      data: {
        ...(updatedMember.toObject ? updatedMember.toObject() : updatedMember),
        commissions,
        totalCommission
      },
      commissions,
      totalCommission,
      message: `${selectedPackage.name} activated and stored in add-on table.`,
      mlm_result: mlmData
    });

  } catch (error) {
    console.error("Error activating package:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message
    });
  }
};

const getMember = async (req, res) => {
  try {
    if (req.user.role !== "ADMIN") {
      return res
        .status(403)
        .json({ success: false, message: "Access Denied", });
    }
    const memberId = req.params.memberId;
    const member = await MemberModel.findOne({
      $or: [
        { Member_id: memberId },
        { member_id: memberId },
        { mobileno: memberId },
        { contactno: memberId },
        { member_code: memberId }
      ]
    });
    if (!member) {
      return res
        .status(404)
        .json({ success: false, message: "Member not found", });
    }
    return res.status(200).json({ success: true, member });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

const UpdateMemberDetails = async (req, res) => {
  try {
    let memberId;

    if (req.user.role === "ADMIN") {
      memberId = req.params.memberId;
    } else {
      memberId = req.user.memberId;
    }

    if (!memberId) {
      return res.status(400).json({
        success: false,
        message: "Member ID is required",
      });
    }

    const { oldPassword, newPassword, ...updateData } = req.body;

    // Find the user by Member_id (not _id)
    const foundUser = await MemberModel.findOne({ Member_id: memberId });

    if (!foundUser) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    // Handle password update
    if (oldPassword && newPassword) {
      if (oldPassword !== foundUser.password) {
        return res.status(401).json({
          success: false,
          message: "Old password is incorrect",
        });
      }
      if (oldPassword === newPassword) {
        return res.status(400).json({
          success: false,
          message: "New password cannot be the same as old password",
        });
      }
      if (newPassword.length <= 5) {
        return res.status(400).json({
          success: false,
          message: "Password must be at least 6 characters long",
        });
      }

      updateData.password = newPassword;
    }

    // Update user details
    const updatedMember = await MemberModel.findOneAndUpdate(
      { Member_id: memberId },
      { $set: updateData },
      { new: true, runValidators: true }
    );

    if (!updatedMember) {
      return res.status(404).json({
        success: false,
        message: "Member not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Member details updated successfully",
      data: updatedMember,
    });
  } catch (error) {
    console.error("Error updating member details:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};
const updateMemberStatus = async (req, res) => {
  try {
    const { memberId } = req.params;
    const { status, upgrade_status } = req.body;

    if (!status && !upgrade_status) {
      return res.status(400).json({ success: false, message: "Status or Upgrade Status is required" });
    }

    let query;
    if (mongoose.Types.ObjectId.isValid(memberId)) {
      query = { _id: memberId };
    } else {
      query = { $or: [{ Member_id: memberId }, { member_id: memberId }] };
    }

    const existingMember = await MemberModel.findOne(query);
    if (!existingMember) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const activationDate = moment().utcOffset("+05:30").format("YYYY-MM-DD");
    const updatePayload = {};

    // Handle main status update
    if (status) {
      if (status === 'active' && existingMember.status === 'active') {
        return res.status(400).json({ success: false, message: "Member is already active." });
      }
      updatePayload.status = status;
    }

    // Handle upgrade_status (UI visibility) update
    if (upgrade_status) {
      updatePayload.upgrade_status = upgrade_status;
    }

    // Special logic for first-time activation from Pending
    if (existingMember.upgrade_status === "Pending" && status === "active") {
      updatePayload.roi_status = 'Active';
      updatePayload.upgrade_status = 'Active';
      updatePayload.roi_payout_count = 0;
      updatePayload.roi_start_date = activationDate;
      updatePayload.roi_last_payout_date = activationDate;
      if (existingMember.package_value && existingMember.package_value > 0) {
        updatePayload.roi_payout_target = 400; // 0.50%/day × 400 days = 200% (2x) of investment
        updatePayload.roi_daily_amount = Math.round(existingMember.package_value * 0.005 * 100) / 100; // 0.50% daily
      }
    }

    const updatedMember = await MemberModel.findOneAndUpdate(query, { $set: updatePayload }, { new: true });

    // ✅ Create "Day 0" Payout and Transaction if newly activated (from Pending)
    if (existingMember.upgrade_status === "Pending" && status === "active") {
      const payoutId = Date.now() + Math.floor(Math.random() * 1000);
      const payout = new PayoutModel({
        payout_id: payoutId,
        date: moment().utcOffset("+05:30").toDate(),
        memberId: updatedMember.Member_id,
        payout_type: "ROI",
        ref_no: `ACT-${updatedMember.Member_id}-0`,
        amount: 0,
        count: 0,
        days: 300,
        status: "Approved",
        description: "Package Activation"
      });

      const activationTx = new TransactionModel({
        transaction_id: `ACT-TX-${payoutId}`,
        transaction_date: activationDate,
        member_id: updatedMember.Member_id,
        Name: updatedMember.Name,
        mobileno: updatedMember.mobileno,
        description: `Package Activation – Daily ROI (Day 0/300)`,
        transaction_type: "ROI Payout",
        ew_credit: "0",
        ew_debit: "0",
        status: "Completed",
        benefit_type: "ROI",
        reference_no: payout.ref_no
      });
      await Promise.all([payout.save(), activationTx.save()]);

      const mlmSponsorCode = updatedMember.sponsor_id || updatedMember.Sponsor_code;
      if (mlmSponsorCode) {
        try {
          await executeActivationMLM({
            memberId: updatedMember.Member_id,
            sponsorCode: mlmSponsorCode,
            skipReferralUpdate: false
          });
        } catch (mlmError) {
          console.warn("⚠️ MLM Commission retry in updateMemberStatus:", mlmError.message);
          try {
            await executeActivationMLM({
              memberId: updatedMember.Member_id,
              sponsorCode: mlmSponsorCode,
              skipReferralUpdate: true
            });
          } catch (retryErr) {
            console.error("❌ MLM Commission Error in updateMemberStatus (rolling back):", retryErr);
            await Promise.allSettled([
              MemberModel.findOneAndUpdate(query, {
                $set: {
                  status: existingMember.status,
                  upgrade_status: existingMember.upgrade_status,
                  roi_status: existingMember.roi_status,
                  roi_payout_count: existingMember.roi_payout_count,
                  roi_start_date: existingMember.roi_start_date,
                  roi_last_payout_date: existingMember.roi_last_payout_date,
                  roi_payout_target: existingMember.roi_payout_target,
                  roi_daily_amount: existingMember.roi_daily_amount
                }
              }),
              PayoutModel.deleteOne({ _id: payout._id }),
              TransactionModel.deleteOne({ _id: activationTx._id })
            ]);
            return res.status(retryErr.statusCode || 500).json({
              success: false,
              message: "Status activation rolled back because MLM commission distribution failed.",
              error: retryErr.message
            });
          }
        }
      }
    }

    return res.status(200).json({
      success: true,
      message: "Member status updated",
      data: updatedMember
    });
  } catch (error) {
    console.error("Error updating member status:", error);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

module.exports = { getMemberDetails, UpdateMemberDetails, getMember, activateMemberPackage, updateMemberStatus };
