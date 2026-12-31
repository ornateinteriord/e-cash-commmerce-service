const MemberModel = require("../../../models/Users/Member");
const PayoutModel = require("../../../models/Payout/Payout");
const TransactionModel = require("../../../models/Transaction/Transaction");
const CommissionModel = require("../../../models/commission.model");
const LevelRoiScheduleModel = require("../../../models/Packages/LevelRoiSchedule");
const moment = require("moment");
const crypto = require("crypto");

const levelRoiPercentages = {
  1: 5,
  2: 2,
  3: 0.5,
  4: 0.5,
  5: 0.5,
  6: 0.25,
  7: 0.25,
  8: 0.25,
  9: 0.25,
  10: 0.25
};

const referralCommissionPercentages = {
  1: 5,
  2: 2,
  3: 0.5,
  4: 0.5,
  5: 0.5,
  6: 0.25,
  7: 0.25,
  8: 0.25,
  9: 0.25,
  10: 0.25
};

const levelBenefitsPercentages = {
  1: 5,
  2: 2,
  3: 0.5,
  4: 0.5,
  5: 0.5,
  6: 0.25,
  7: 0.25,
  8: 0.25,
  9: 0.25,
  10: 0.25
};

/*
const roiCommissionPercentages = {
  1: 20,
  2: 3,
  3: 1,
  4: 1,
  5: 1,
  6: 1,
  7: 1,
  8: 1,
  9: 1,
  10: 1
};
*/

const getOrdinal = (number) => {
  const suffixes = ["th", "st", "nd", "rd"];
  const value = number % 100;
  return number + (suffixes[(value - 20) % 10] || suffixes[value] || suffixes[0]);
};

const MEMBER_UPLINE_FIELDS = "Member_id member_id member_code Name name mobileno contactno sponsor_id Sponsor_code introducer status level direct_referrals";

const findUplineSponsors = async (memberId, maxLevels = 20, preloadedMember = null) => {
  const uplineSponsors = [];
  const visited = new Set([String(memberId)]);
  let currentMember = preloadedMember || await MemberModel.findOne({
    $or: [
      { Member_id: memberId },
      { member_id: memberId },
      { member_code: memberId },
      { mobileno: memberId }
    ]
  }).select(MEMBER_UPLINE_FIELDS).lean();

  let currentMemberId = memberId;
  let level = 0;

  while (level < maxLevels && currentMember) {
    const sponsorIdentifier = currentMember.sponsor_id || currentMember.Sponsor_code || currentMember.introducer;
    if (!sponsorIdentifier || String(sponsorIdentifier) === String(currentMemberId)) {
      break; // No more sponsors or self-referral
    }

    const sponsor = await MemberModel.findOne({
      $or: [{ Member_id: sponsorIdentifier }, { member_id: sponsorIdentifier }, { member_code: sponsorIdentifier }, { mobileno: sponsorIdentifier }]
    }).select(MEMBER_UPLINE_FIELDS).lean();
    if (!sponsor) {
      break; // Sponsor not found
    }

    const sponsorActualId = String(sponsor.Member_id || sponsor.member_id);
    if (visited.has(sponsorActualId)) {
      console.warn(`⚠️ Circular referral detected in upline tree at level ${level + 1} for ${sponsorActualId}. Stopping tree traversal.`);
      break;
    }
    visited.add(sponsorActualId);

    // Defer direct_referrals countDocuments fallback to a single batch query after the loop
    const hasArrayCount = Array.isArray(sponsor.direct_referrals) && sponsor.direct_referrals.length > 0;
    const directCount = hasArrayCount ? sponsor.direct_referrals.length : null;

    level++;
    uplineSponsors.push({
      level: level,
      sponsor_id: sponsor.Member_id || sponsor.member_id,
      Sponsor_code: sponsor.member_code || sponsor.Member_id,
      sponsor_name: sponsor.Name || sponsor.name,
      sponsor_mobileno: sponsor.mobileno || sponsor.contactno,
      sponsored_member_id: currentMemberId, // The member who triggered this commission
      sponsor_status: sponsor.status,
      sponsor_level: Number(sponsor.level) || 0,
      direct_referrals_count: directCount ?? 0,
      _needsDirectCount: !hasArrayCount,
      _lookupKeys: [sponsor.Member_id, sponsor.member_id, sponsor.member_code].filter(Boolean)
    });

    // Reuse already-fetched sponsor for next iteration (avoids redundant findOne)
    currentMember = sponsor;
    currentMemberId = sponsorActualId;
  }

  // Single batch query for any uplines that didn't have direct_referrals cached on their doc
  const needCountUplines = uplineSponsors.filter((u) => u._needsDirectCount);
  if (needCountUplines.length > 0) {
    const allSponsorKeys = [...new Set(needCountUplines.flatMap((u) => u._lookupKeys))];
    if (allSponsorKeys.length > 0) {
      const children = await MemberModel.find({
        $or: [
          { sponsor_id: { $in: allSponsorKeys } },
          { Sponsor_code: { $in: allSponsorKeys } }
        ]
      }).select("sponsor_id Sponsor_code").lean();

      const countsByKey = new Map();
      for (const c of children) {
        if (c.sponsor_id) countsByKey.set(c.sponsor_id, (countsByKey.get(c.sponsor_id) || 0) + 1);
        if (c.Sponsor_code && c.Sponsor_code !== c.sponsor_id) {
          countsByKey.set(c.Sponsor_code, (countsByKey.get(c.Sponsor_code) || 0) + 1);
        }
      }
      for (const u of needCountUplines) {
        const seen = new Set();
        let total = 0;
        for (const k of u._lookupKeys) {
          if (!seen.has(k)) {
            seen.add(k);
            total = Math.max(total, countsByKey.get(k) || 0);
          }
        }
        u.direct_referrals_count = total;
      }
    }
  }
  for (const u of uplineSponsors) {
    delete u._needsDirectCount;
    delete u._lookupKeys;
  }

  return uplineSponsors;
};


const calculateCommissions = async (newMemberId, directSponsorId, specificAmount = null, pkgType = "Base", precomputedUplines = null, preloadedMember = null) => {
  try {
    // Find the new member
    const newMember = preloadedMember || await MemberModel.findOne({
      $or: [{ Member_id: newMemberId }, { member_id: newMemberId }]
    }).lean();
    if (!newMember) {
      console.error(`❌ New member ${newMemberId} not found for commission calculation`);
      return [];
    }

    // Skip all MLM commissions if member activated with a Non-Income package
    if (newMember.is_non_income || String(newMember.spackage || "").toLowerCase().includes("non income") || String(newMember.spackage || "").toLowerCase().includes("nonincome")) {
      console.log(`ℹ️ [NON-INCOME PACKAGE] Member ${newMemberId} is on a Non-Income package (${newMember.spackage}). Skipping commission calculation.`);
      return [];
    }

    // Determine package value flexibly
    let packageValue = Number(specificAmount);
    if (isNaN(packageValue) || packageValue <= 0) {
      packageValue = Number(newMember.package_value || newMember.amount || 0);
      if (isNaN(packageValue) || packageValue <= 0) {
        const pkgStr = String(newMember.spackage || "");
        const match = pkgStr.match(/(\d+)/);
        if (match) packageValue = Number(match[1]);
      }
    }

    if (!packageValue || packageValue <= 0) {
      console.log(`⚠️ New member ${newMemberId} has invalid package amount: ${packageValue}`);
      return [];
    }

    // Find all upline sponsors up to 10 levels (reuse precomputed if provided)
    const uplineSponsors = Array.isArray(precomputedUplines)
      ? precomputedUplines
      : await findUplineSponsors(newMemberId, 10, newMember);

    if (uplineSponsors.length === 0) {
      return [];
    }

    const commissions = [];

    const sourceVendorCode = newMember.member_code || newMemberId;

    // Process each upline sponsor
    for (const upline of uplineSponsors) {
      // --- 1. Level 1: DIRECT REFERRAL BONUS (ADD DIRECTLY, NO LEVEL CHECK) ---
      const refPercentage = referralCommissionPercentages[1] || 5;
      if (upline.level === 1 && refPercentage > 0) {
        const refAmount = Number(((packageValue * refPercentage) / 100).toFixed(2));
        if (refAmount > 0) {
          commissions.push({
            level: 1,
            sponsor_id: upline.sponsor_id,
            Sponsor_code: upline.Sponsor_code,
            sponsor_name: upline.sponsor_name,
            sponsor_mobileno: upline.sponsor_mobileno,
            sponsored_member_id: upline.sponsored_member_id,
            new_member_id: newMemberId,
            new_member_name: newMember.Name || newMember.name,
            amount: refAmount,
            percentage: refPercentage,
            packageValue: packageValue,
            payout_type: `Level 1 Referral Benefits (Invest Amount)`,
            description: `Level 1 Direct Referral Benefits (${refPercentage}%) from vendor ${sourceVendorCode}'s investment (₹${packageValue})`,
            sponsor_status: upline.sponsor_status
          });
          console.log(`✅ [DIRECT REFERRAL BENEFITS] Level 1: ${upline.sponsor_name} (${upline.sponsor_id}) gets ₹${refAmount} (${refPercentage}%) directly`);
        }
      }

      // --- 2. Levels 2 to 10: PRODUCT LEVEL INCOME ---
      // User Rule:
      // - Level 1: Direct referral income generated directly with NO level check.
      // - Levels 2 to 10: To unlock Level N income, Sponsor must have level >= N (up to Level 10).
      const levelPercentage = levelBenefitsPercentages[upline.level] || 0;
      if (levelPercentage > 0 && upline.level > 1) {
        // Strictly check the sponsor's LEVEL (from MemberModel.level / Dashboard Level Badge)
        const sponsorLevel = Number(upline.sponsor_level) || 0;

        // Level N check: Sponsor must have level >= upline.level (e.g. Level 2 requires level >= 2, Level 5 requires level >= 5, Level 8 requires level >= 8)
        if (sponsorLevel < upline.level) {
          console.log(`⏭️ [LEVEL BONUS SKIPPED] Level ${upline.level}: ${upline.sponsor_name} (${upline.sponsor_id}) is at Level ${sponsorLevel} (Requires min Level >= ${upline.level}). Commission skipped.`);
          continue;
        }

        const levelAmount = Number(((packageValue * levelPercentage) / 100).toFixed(2));
        if (levelAmount > 0) {
          commissions.push({
            level: upline.level,
            sponsor_id: upline.sponsor_id,
            Sponsor_code: upline.Sponsor_code,
            sponsor_name: upline.sponsor_name,
            sponsor_mobileno: upline.sponsor_mobileno,
            sponsored_member_id: upline.sponsored_member_id,
            new_member_id: newMemberId,
            new_member_name: newMember.Name || newMember.name,
            amount: levelAmount,
            percentage: levelPercentage,
            packageValue: packageValue,
            payout_type: `Level ${upline.level} Vendor Benefits`,
            description: `Level ${upline.level} Vendor Benefits (${levelPercentage}%) from vendor ${sourceVendorCode}'s investment (₹${packageValue})`,
            sponsor_status: upline.sponsor_status
          });
          console.log(`✅ [LEVEL BONUS] Level ${upline.level}: ${upline.sponsor_name} (${upline.sponsor_id}) gets ₹${levelAmount} (${levelPercentage}%)`);
        }
      }
    }

    return commissions;

  } catch (error) {
    console.error("❌ Error calculating commissions:", error);
    throw error;
  }
};

/**
 * Processes commissions by creating payouts and transactions for each eligible sponsor
 * 
 * @param {Array} commissions - Array of commission objects from calculateCommissions
 * @returns {Array} Array of results with success/failure status for each commission
 */
const processSingleCommission = async (commission, session = null) => {
  try {
    // Flexible sponsor lookup (supports Member_id, member_id, mobileno, member_code)
    const sponsor = await MemberModel.findOne({
      $or: [
        { Member_id: commission.sponsor_id },
        { member_id: commission.sponsor_id },
        { mobileno: commission.sponsor_id },
        { member_code: commission.sponsor_id }
      ]
    }).select("Member_id Name name mobileno level").session(session).lean();

    if (!sponsor) {
      return {
        success: false,
        level: commission.level,
        sponsor_id: commission.sponsor_id,
        sponsor_name: commission.sponsor_name,
        error: `Sponsor not found (${commission.sponsor_id})`
      };
    }

    // LEVEL 1: DIRECT COMMISSION IS ADDED DIRECTLY (NO LEVEL CHECK)
    // LEVELS 2-10: To unlock Level N, sponsor must have level >= N
    if (commission.level > 1) {
      const sponsorLevel = Number(sponsor.level) || 0;

      if (sponsorLevel < commission.level) {
        return {
          success: false,
          level: commission.level,
          sponsor_id: commission.sponsor_id,
          sponsor_name: commission.sponsor_name,
          error: `Sponsor is at Level ${sponsorLevel}, requires min Level >= ${commission.level} for Level ${commission.level} commission`
        };
      }
    }

    // Prevent duplicate commission for the same buyer, level and amount processed within the last 10 minutes
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    const existingRecentTx = await TransactionModel.findOne({
      member_id: { $in: [commission.sponsor_id, commission.Sponsor_code].filter(Boolean) },
      level: commission.level,
      $and: [
        {
          $or: [
            { related_member_id: commission.new_member_id },
            { description: new RegExp(`member ${commission.new_member_id}`, 'i') }
          ]
        },
        { createdAt: { $gte: tenMinutesAgo } }
      ]
    }).select("_id").session(session).lean();

    if (existingRecentTx) {
      console.warn(`⚠️ [DUPLICATE BLOCKED] Commission already processed recently for sponsor ${commission.sponsor_id} from ${commission.new_member_id} at Level ${commission.level}. Skipping duplicate.`);
      return {
        success: false,
        skippedDuplicate: true,
        level: commission.level,
        sponsor_id: commission.sponsor_id,
        error: "Duplicate commission already processed recently"
      };
    }

    // Generate unique payout ID
    const payoutId = Date.now() + crypto.randomInt(1000, 99999) + commission.level;

    // Create payout record
    const payout = new PayoutModel({
      payout_id: payoutId.toString(),
      date: new Date().toISOString().split('T')[0],
      memberId: commission.sponsor_id,
      payout_type: commission.payout_type,
      ref_no: commission.new_member_id,
      amount: commission.amount,
      level: commission.level,
      sponsored_member_id: commission.new_member_id,
      sponsor_id: commission.sponsor_id,
      status: "Completed",
      Name: sponsor.Name || sponsor.name,
      mobileno: sponsor.mobileno,
      description: commission.description,
      sponsor_status: commission.sponsor_status
    });

    const [_, transaction] = await Promise.all([
      payout.save({ session }),
      createLevelBenefitsTransaction({
        payout_id: payoutId.toString(),
        memberId: commission.sponsor_id,
        payout_type: commission.payout_type,
        amount: commission.amount,
        level: commission.level,
        new_member_id: commission.new_member_id,
        new_member_name: commission.new_member_name,
        sponsor_name: sponsor.Name || sponsor.name,
        sponsor_mobileno: sponsor.mobileno
      }, session)
    ]);

    // Create commission record
    const commissionRecord = new CommissionModel({
      commission_id: `COM-${payoutId}`,
      beneficiary_id: commission.sponsor_id,
      beneficiary_name: sponsor.Name || commission.sponsor_name,
      beneficiary_type: "MEMBER",
      source_id: commission.new_member_id,
      source_name: commission.new_member_name,
      source_type: "MEMBER",
      transaction_id: transaction.transaction_id,
      transaction_date: new Date(),
      account_type: commission.payout_type,
      account_type_id: "MLM_LEVEL_INCOME",
      transaction_amount: commission.packageValue || 0,
      commission_rate: commission.percentage || 0,
      commission_amount: commission.amount,
      level: commission.level,
      status: "CREDITED",
      credited_at: new Date()
    });

    await commissionRecord.save({ session });

    return {
      success: true,
      level: commission.level,
      sponsor_id: commission.sponsor_id,
      amount: commission.amount,
      payout_doc_id: payout._id,
      tx_doc_id: transaction._id,
      commission_doc_id: commissionRecord._id
    };
  } catch (error) {
    console.error(`❌ Error processing commission for level ${commission.level} (${commission.sponsor_id}):`, error);
    return {
      success: false,
      skippedDuplicate: false,
      level: commission.level,
      sponsor_id: commission.sponsor_id,
      error: error.message
    };
  }
};

const processCommissions = async (commissions, session = null) => {
  try {
    if (session) {
      const results = [];
      for (const commission of commissions) {
        results.push(await processSingleCommission(commission, session));
      }
      return results;
    }

    return await Promise.all(commissions.map((commission) => processSingleCommission(commission, null)));

  } catch (error) {
    console.error("❌ Error in processCommissions:", error);
    throw error;
  }
};

const createLevelBenefitsTransaction = async (transactionData, session = null) => {
  try {
    const { payout_id, memberId, payout_type, amount, level, new_member_id, new_member_name, sponsor_name, sponsor_mobileno } = transactionData;

    // Fixed: Performance optimization - don't query for last ID on every iteration
    // Use a unique compound ID to ensure consistency and speed in high-concurrency 
    const newTransactionId = `T-L-${payout_id}-${crypto.randomBytes(2).toString("hex")}`;

    const isReferral = payout_type.includes('Referral Bonus') || level === 1;
    const commissionAmount = Number(amount.toFixed(2));

    const transaction = new TransactionModel({
      transaction_id: newTransactionId,
      transaction_date: new Date(),
      member_id: memberId,
      Name: sponsor_name,
      mobileno: sponsor_mobileno,
      reference_no: (payout_id || '').toString(),
      description: payout_type,
      transaction_type: isReferral ? "Referral Bonus" : "Level Income",
      vw_credit: "0",
      ew_credit: commissionAmount.toString(),
      pw_credit: "0",
      tw_credit: "0",
      uw_credit: "0",
      fd_credit: "0",
      ew_debit: "0",
      status: "Completed",
      level: level,
      benefit_type: level === 1 ? "direct" : "indirect",
      related_member_id: new_member_id,
      related_member_name: new_member_name,
      related_payout_id: payout_id
    });

    await transaction.save({ session });

    // User Rule: Referral & Level income credited ONLY to Earning Wallet (not product wallet or first normal wallet)
    const sponsorLookup = { $or: [{ Member_id: memberId }, { member_id: memberId }] };
    await MemberModel.findOneAndUpdate(
      sponsorLookup,
      { 
        $inc: {
          earning_wallet: commissionAmount
        } 
      },
      { session }
    );

return transaction;

  } catch (error) {
  console.error("❌ Error creating transaction:", error);
  throw error;
}
};

const updateSponsorReferrals = async (sponsorId, newMemberId) => {
  try {
    const sponsorQuery = {
      $or: [
        { Member_id: sponsorId },
        { member_id: sponsorId },
        { mobileno: sponsorId },
        { member_code: sponsorId }
      ]
    };
    const sponsor = await MemberModel.findOne(sponsorQuery);
    if (!sponsor) {
      console.error(`Sponsor not found: ${sponsorId}`);
      return;
    }

    const actualSponsorId = sponsor.Member_id || sponsor.member_id;

    // Track direct referrals
    const referrals = Array.isArray(sponsor.direct_referrals) ? [...sponsor.direct_referrals] : [];
    if (newMemberId && !referrals.includes(newMemberId)) {
      referrals.push(newMemberId);
    }

    // Count all direct members in DB matching sponsor
    const possibleSponsorIds = [
      sponsor.Member_id,
      sponsor.member_id,
      sponsor.mobileno,
      sponsor.contactno,
      sponsor.member_code
    ].filter(Boolean);

    const dbDirectCount = await MemberModel.countDocuments({
      $or: [
        { introducer: { $in: possibleSponsorIds } },
        { sponsor_id: { $in: possibleSponsorIds } },
        { Sponsor_code: { $in: possibleSponsorIds } }
      ]
    });

    const totalDirects = Math.max(referrals.length, dbDirectCount);
    // When vendor refers another vendor, level increases with each direct referral until max 20
    const newLevel = Math.min(20, Math.max(Number(sponsor.level) || 0, totalDirects));

    await MemberModel.findOneAndUpdate(
      { _id: sponsor._id },
      {
        $addToSet: { direct_referrals: newMemberId },
        $inc: { total_team: 1 },
        $set: { level: newLevel }
      }
    );

    console.log(`✅ Updated referrals for ${actualSponsorId}: Added ${newMemberId}, new level: ${newLevel} (total direct referrals: ${totalDirects})`);

    // --- Distribute 1 Token to up to 20 upline sponsors ---
    try {
      let uplineSponsors = [];
      if (newMemberId) {
        uplineSponsors = await findUplineSponsors(newMemberId, 20);
      }

      if (uplineSponsors && uplineSponsors.length > 0) {
        for (const upline of uplineSponsors) {
          if (upline.sponsor_id) {
            await MemberModel.updateOne(
              {
                $or: [
                  { Member_id: upline.sponsor_id },
                  { member_id: upline.sponsor_id },
                  { member_code: upline.sponsor_id },
                  { mobileno: upline.sponsor_id }
                ]
              },
              {
                $inc: { token: 1 }
              }
            );
            console.log(`🪙 Awarded 1 token to Level ${upline.level} upline vendor (${upline.sponsor_id})`);
          }
        }
      } else if (actualSponsorId) {
        // Fallback: If uplines list is empty, ensure direct sponsor at least gets 1 token
        await MemberModel.updateOne(
          { _id: sponsor._id },
          { $inc: { token: 1 } }
        );
        console.log(`🪙 Awarded 1 token to direct sponsor ${actualSponsorId}`);
      }
    } catch (tokenErr) {
      console.error("❌ Error distributing upline referral tokens:", tokenErr);
    }

  } catch (error) {
    console.error("❌ Error updating referrals:", error);
    throw error;
  }
};

const getUplineTree = async (memberIdOrReq, maxLevelsOrRes = 15) => {
  const isExpressHandler = Boolean(
    memberIdOrReq &&
    typeof memberIdOrReq === 'object' &&
    memberIdOrReq.params !== undefined &&
    maxLevelsOrRes &&
    typeof maxLevelsOrRes.json === 'function'
  );

  let memberId;
  let maxLevels = 15;
  let res = null;

  if (isExpressHandler) {
    const req = memberIdOrReq;
    res = maxLevelsOrRes;
    memberId = req.params?.id || req.user?.memberId;
  } else {
    memberId = memberIdOrReq;
    maxLevels = typeof maxLevelsOrRes === 'number' ? maxLevelsOrRes : 15;
  }

  try {
    const uplines = await findUplineSponsors(memberId, maxLevels);
    const tree = uplines.map((u) => {
      const rate = u.level === 1
        ? (referralCommissionPercentages[1] || 0)
        : (levelBenefitsPercentages[u.level] || 0);

      const isActive = String(u.sponsor_status || "").toLowerCase() === "active";
      const sponsorLvl = Number(u.sponsor_level) || 0;
      const directCount = Number(u.direct_referrals_count) || 0;
      let eligible = isActive;
      // User Rule: Direct referral (Level 1) is always eligible if active.
      // Levels 2 to 10: Sponsor must have level >= u.level
      if (u.level > 1 && sponsorLvl < u.level) eligible = false;

      return {
        level: u.level,
        member_id: u.sponsor_id,
        name: u.sponsor_name,
        member_code: u.Sponsor_code,
        status: u.sponsor_status,
        member_level: sponsorLvl,
        direct_referrals_count: directCount,
        commission_rate: rate,
        eligible: eligible
      };
    });

    if (isExpressHandler) {
      return res.status(200).json({ success: true, data: tree });
    }
    return tree;
  } catch (error) {
    console.error("❌ Error getting upline tree:", error);
    if (isExpressHandler) {
      return res.status(500).json({ success: false, message: error.message });
    }
    return [];
  }
};

const getCommissionSummary = () => {
  return {
    total_levels: 10,
    referral_rates: referralCommissionPercentages,
    level_rates: levelBenefitsPercentages,
    level_roi_rates: levelRoiPercentages,
    condition: "Level 1: 5% Direct Referral (No level check). Levels 2 to 10: To unlock Level N commission, sponsor must have Level >= N (up to Level 10)."
  };
};

const processMemberActivation = async (activatedMemberId) => {
  return { success: false, message: "Commissions Disabled" };
  /*
  try {
    const member = await MemberModel.findOne({ Member_id: activatedMemberId });
    if (!member) {
      return { success: false, message: "Member not found" };
    }

    let sponsor = null;
    if (member.sponsor_id) {
      sponsor = await MemberModel.findOne({ Member_id: member.sponsor_id });
    }

    if (!sponsor) {
      return { success: false, message: "Sponsor not found" };
    }

    if (sponsor.status !== "active") {
      await updateSponsorReferrals(sponsor.Member_id, member.Member_id).catch(e => console.error(e));
      return { success: false, message: "Sponsor not active; payout skipped" };
    }

    const amount = commissionRates[1] || 0;
    if (amount <= 0) {
      return { success: false, message: "No commission configured for level 1" };
    }

    const payoutId = Date.now() + Math.floor(Math.random() * 1000) + 1;

    const payout = new PayoutModel({
      payout_id: payoutId,
      date: new Date().toISOString().split("T")[0],
      memberId: sponsor.Member_id,
      payout_type: `1st Level Benefits`,
      ref_no: member.Member_id,
      amount: amount,
      level: 1,
      sponsored_member_id: member.Member_id,
      sponsor_id: sponsor.Member_id,
      status: "Completed",
      description: `Direct referral commission from vendor ${member.member_code || member.Member_id}`
    });

    await payout.save();

    const transaction = await createLevelBenefitsTransaction({
      payout_id: payoutId,
      memberId: sponsor.Member_id,
      payout_type: payout.payout_type,
      amount: amount,
      level: 1,
      new_member_id: member.Member_id
    });

    await updateSponsorReferrals(sponsor.Member_id, member.Member_id);

    return {
      success: true,
      payout,
      transaction
    };

  } catch (error) {
    console.error("❌ Error in processMemberActivation:", error);
    throw error;
  }
  */
};

/**
 * Distributes commission to 10 levels of upline sponsors when a member receives ROI
 * 
 * @param {string} memberId - The member ID who received ROI
 * @param {number} roiAmount - The ROI amount received
 * @returns {Promise<Array>} Results of commission distribution
 */
/* DISABLED AS PER USER REQUEST (NO ROI)
const distributeROICommission = async (memberId, roiAmount, session = null, customDate = null, sourceRef = "Base") => {
  try {
    if (!roiAmount || roiAmount <= 0) return [];

    // Find the source member to get their name
    const sourceMember = await MemberModel.findOne({ Member_id: memberId }).session(session);
    if (!sourceMember) return [];

    // Find all upline sponsors up to 10 levels
    const uplineSponsors = await findUplineSponsors(memberId, 10);
    if (uplineSponsors.length === 0) return [];

    const results = [];

    for (const upline of uplineSponsors) {
      // Only active sponsors are eligible for commissions
      if (upline.sponsor_status !== 'active') {
        results.push({
          level: upline.level,
          sponsor_id: upline.sponsor_id,
          success: false,
          error: "Sponsor not active"
        });
        continue;
      }

      // Get percentage based on level
      const percentage = roiCommissionPercentages[upline.level] || 0;
      if (percentage <= 0) continue;

      const commissionAmount = Number(((roiAmount * percentage) / 100).toFixed(2));
      if (commissionAmount <= 0) continue;

      const payoutId = Date.now() + Math.floor(Math.random() * 1000) + upline.level + Math.floor(Math.random() * 1000);
      const today = customDate || new Date().toISOString().split('T')[0];

      // Create payout record
      const payout = new PayoutModel({
        payout_id: payoutId.toString(),
        date: today,
        memberId: upline.sponsor_id,
        payout_type: "ROI Level Benefit",
        // ✅ FIXED: ref_no must be unique per day/member/level/source to avoid DB collision
        ref_no: `ROI-L-${memberId}-${upline.level}-${today}-${sourceRef}`,
        amount: commissionAmount,
        level: upline.level,
        sponsored_member_id: memberId,
        sponsor_id: upline.sponsor_id,
        status: "Completed",
        Name: upline.sponsor_name,
        mobileno: upline.sponsor_mobileno,
        const sourceVendorCode = sourceMember?.member_code || memberId;
        description: `ROI Level ${upline.level} benefit (${percentage}%) from vendor ${sourceVendorCode}'s ROI (₹${roiAmount})`,
        sponsor_status: upline.sponsor_status
      });

      await payout.save({ session });

      // Fixed: Use unique transaction ID based on payoutId to skip slow DB reads
      const newTransactionId = `T-ROI-L-${payoutId}-${Math.floor(Math.random() * 1000)}`;

      const transaction = new TransactionModel({
        transaction_id: newTransactionId,
        transaction_date: today,
        member_id: upline.sponsor_id,
        Name: upline.sponsor_name,
        mobileno: upline.sponsor_mobileno,
        reference_no: payoutId.toString(),
        description: `ROI Level ${upline.level} Benefit`,
        transaction_type: "ROI Level Benefit",
        ew_credit: commissionAmount.toString(),
        ew_debit: "0",
        status: "Completed",
        level: upline.level,
        benefit_type: "ROI Level Income",
        related_member_id: memberId,
        related_member_name: sourceMember.Name,
        related_payout_id: payoutId
      });

      await transaction.save({ session });

      // Add amount to sponsor's wallet balance
      await MemberModel.findOneAndUpdate(
        { Member_id: upline.sponsor_id },
        { $inc: { wallet_balance: commissionAmount } },
        { session }
      );

      results.push({
        level: upline.level,
        sponsor_id: upline.sponsor_id,
        amount: commissionAmount,
        success: true
      });

      console.log(`💰 ROI Level ${upline.level}: ${upline.sponsor_id} gets ₹${commissionAmount} from ${memberId}`);
    }

    return results;

  } catch (error) {
    console.error("❌ Error in distributeROICommission:", error);
    throw error;
  }
};
*/
const distributeROICommission = async (memberId, roiAmount, session = null, customDate = null, sourceRef = "Base") => {
  return [];
};

/**
 * Creates 100-day Level ROI schedules for upline sponsors up to 7 levels.
 * Eligibility: Sponsor must be active AND completed 3X business / 3 levels (rank level >= 3).
 * 
 * Rates:
 * Level 1: 10% total over 100 days (0.10%/day)
 * Level 2: 3% total over 100 days (0.03%/day)
 * Level 3: 2% total over 100 days (0.02%/day)
 * Level 4 to 7: 1% total over 100 days (0.01%/day each)
 * 
 * @param {string} newMemberId - The newly activated member
 * @param {number} packageAmount - The package investment amount
 * @returns {Array} List of created schedule records
 */
const createLevelRoiSchedules = async (newMemberId, packageAmount, precomputedUplines = null, preloadedMember = null, options = {}) => {
  try {
    const { isAddOn = false } = options || {};
    if (!packageAmount || Number(packageAmount) <= 0) {
      console.log(`⚠️ Invalid package amount for Level ROI schedules: ${packageAmount}`);
      return [];
    }

    const newMember = preloadedMember || await MemberModel.findOne({
      $or: [{ Member_id: newMemberId }, { member_id: newMemberId }]
    }).lean();

    if (!newMember) {
      console.error(`❌ Member ${newMemberId} not found for Level ROI schedule creation`);
      return [];
    }

    // Skip all Level ROI schedules if member activated with a Non-Income package
    if (newMember.is_non_income || String(newMember.spackage || "").toLowerCase().includes("non income") || String(newMember.spackage || "").toLowerCase().includes("nonincome")) {
      console.log(`ℹ️ [NON-INCOME PACKAGE] Member ${newMemberId} is on a Non-Income package (${newMember.spackage}). Skipping Level ROI schedules.`);
      return [];
    }

    const uplineSponsors = Array.isArray(precomputedUplines)
      ? precomputedUplines
      : await findUplineSponsors(newMemberId, 10, newMember);
    if (!uplineSponsors || uplineSponsors.length === 0) {
      console.log(`ℹ️ No upline sponsors found for ${newMemberId}`);
      return [];
    }

    // Fetch all existing schedules for this member in a single query (only used for primary deduplication)
    const existingSchedules = isAddOn
      ? []
      : await LevelRoiScheduleModel.find({
          from_member_id: newMemberId,
          status: { $in: ["Active", "Paused", "Completed"] }
        }).select("sponsor_id level").lean();
    const existingKeys = new Set(existingSchedules.map(s => `${s.sponsor_id}:${s.level}`));

    const schedulesToInsert = [];
    const todayStr = moment().utcOffset("+05:30").format("YYYY-MM-DD");
    const downlineDailyRoi = isAddOn
      ? Number((Number(packageAmount) * 0.005).toFixed(2))
      : Number(newMember.roi_daily_amount) > 0
      ? Number(newMember.roi_daily_amount)
      : Number((packageAmount * 0.005).toFixed(2));

    for (const upline of uplineSponsors) {
      if (upline.level > 10) continue;

      const isActive = String(upline.sponsor_status || "").toLowerCase() === "active";
      const sponsorRank = Number(upline.sponsor_level) || 0;

      if (!isActive) {
        console.log(`⏭️ [100-Day Level ROI Skipped] Level ${upline.level}: ${upline.sponsor_name} (${upline.sponsor_id}) is inactive.`);
        continue;
      }

      if (upline.level > 1 && sponsorRank < upline.level) {
        console.log(`⏭️ [100-Day Level ROI Skipped] Level ${upline.level}: ${upline.sponsor_name} (${upline.sponsor_id}) has Level ${sponsorRank} (Requires Level >= ${upline.level}).`);
        continue;
      }
      const percentage = levelRoiPercentages[upline.level] || 0;
      if (percentage <= 0) continue;

      if (existingKeys.has(`${upline.sponsor_id}:${upline.level}`)) {
        console.log(`⏭️ [100-Day Level ROI Skipped] Schedule already exists for member ${newMemberId} -> sponsor ${upline.sponsor_id} at Level ${upline.level}.`);
        continue;
      }

      const dailyAmount = Number(((downlineDailyRoi * percentage) / 100).toFixed(2));
      const totalAmount = Number((dailyAmount * 100).toFixed(2));

      if (dailyAmount <= 0) continue;

      const scheduleId = `LROI_${Date.now()}_L${upline.level}_${crypto.randomBytes(3).toString("hex")}`;

      schedulesToInsert.push({
        schedule_id: scheduleId,
        sponsor_id: upline.sponsor_id,
        sponsor_name: upline.sponsor_name,
        sponsor_level: sponsorRank,
        level: upline.level,
        from_member_id: newMemberId,
        from_member_code: newMember.member_code || newMemberId,
        from_member_name: newMember.Name || newMember.name,
        package_amount: Number(packageAmount),
        downline_daily_roi: downlineDailyRoi,
        total_percentage: percentage,
        total_amount: totalAmount,
        daily_amount: dailyAmount,
        target_days: 100,
        payout_count: 0,
        total_paid: 0,
        status: "Active",
        start_date: todayStr
      });
    }

    if (schedulesToInsert.length === 0) {
      return [];
    }

    const createdSchedules = await LevelRoiScheduleModel.insertMany(schedulesToInsert);
    return createdSchedules;
  } catch (error) {
    console.error("❌ Error creating 100-day Level ROI schedules:", error);
    throw error;
  }
};

const syncReferralTokens = async (req, res) => {
  try {
    // Bulk overwrite disabled to preserve existing stored token balances.
    // Tokens are safely incremented on each new referral.
    const result = {
      success: true,
      message: "Tokens are maintained incrementally on each referral. Existing balances preserved.",
    };

    if (res && typeof res.json === 'function') {
      return res.status(200).json(result);
    }
    return result;
  } catch (error) {
    console.error("❌ Error syncing referral tokens:", error);
    if (res && typeof res.status === 'function') {
      return res.status(500).json({ success: false, message: error.message });
    }
    throw error;
  }
};

module.exports = {
  referralCommissionPercentages,
  levelBenefitsPercentages,
  commissionRates: levelBenefitsPercentages,
  levelRoiPercentages,
  createLevelRoiSchedules,
  getOrdinal,
  findUplineSponsors,
  createLevelBenefitsTransaction,
  updateSponsorReferrals,
  syncReferralTokens,
  calculateCommissions,
  processCommissions,
  getUplineTree,
  getCommissionSummary,
  processMemberActivation,
  distributeROICommission
};
