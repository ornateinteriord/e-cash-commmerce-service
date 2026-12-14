const MemberModel = require("../../../models/Users/Member");
const AddOnPackageModel = require("../../../models/Packages/AddOnPackage");
const CommissionModel = require("../../../models/commission.model");
const LevelRoiScheduleModel = require("../../../models/Packages/LevelRoiSchedule");

/**
 * Get multi-level sponsorship data for a member
 * Returns data for up to 15 levels of sponsorship
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @returns {Object} Response with sponsorship data for up to 15 levels
 */
const getMultiLevelSponsorship = async (req, res) => {
  try {
    // Get member ID from authenticated user token or route parameter
    const memberId = req.user?.memberId || req.user?.id || req.params?.id;

    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member ID is required" });
    }

    // Array to store level-wise data
    const levelData = [];
    const MAX_LEVELS = 15;

    // Process each level
    let currentLevelMemberIds = [memberId];

    for (let level = 1; level <= MAX_LEVELS; level++) {
      if (currentLevelMemberIds.length === 0) break;

      // Find all members sponsored by current level members across all sponsor field variants
      const nextLevelMembers = await MemberModel.find({ 
        $or: [
  { Sponsor_code: { $in: currentLevelMemberIds } },
  { sponsor_id: { $in: currentLevelMemberIds } },
  { introducer: { $in: currentLevelMemberIds } }
]
      }).select("Member_id member_id status").lean();

if (nextLevelMembers.length === 0) break;

// Count active and pending members (case-insensitive check)
const activeCount = nextLevelMembers.filter(member =>
  member.status === "active" || member.status === "Active" || member.status === "APPROVED"
).length;
const pendingCount = nextLevelMembers.length - activeCount;

// Add level data to result
levelData.push({
  level,
  total: nextLevelMembers.length,
  active: activeCount,
  pending: pendingCount,
});

// Set up next level member IDs supporting both uppercase and lowercase properties
currentLevelMemberIds = nextLevelMembers
  .map(member => member.Member_id || member.member_id)
  .filter(Boolean);
    }

return res.status(200).json({
  success: true,
  data: levelData
});
    
  } catch (error) {
  console.error("Error in getMultiLevelSponsorship:", error);
  return res.status(500).json({
    success: false,
    message: "Server error",
    error: error.message
  });
}
};

/**
 * Get dynamic user-level downline hierarchy for the authenticated member.
 * Uses level-wise BFS $in queries + a single batch add-on query for scalability.
 */
const getUserDownlineHierarchy = async (req, res) => {
  try {
    const authMemberId = req.user?.memberId || req.user?.id;
    if (!authMemberId) {
      return res.status(401).json({ success: false, message: "Unauthorized: Member ID not found" });
    }

    const memberSelect =
      "Member_id member_id member_code Name name package_value amount level status Sponsor_code sponsor_id introducer Date_of_joining";

    const rootMember = await MemberModel.findOne({
      $or: [
        { Member_id: authMemberId },
        { member_id: authMemberId },
        { member_code: authMemberId },
      ],
    })
      .select(memberSelect)
      .lean();

    if (!rootMember) {
      return res.status(404).json({ success: false, message: "Member not found" });
    }

    const MAX_LEVELS = 15;
    const visited = new Set();

    const addMemberKeysToSet = (m, set) => {
      if (m.Member_id) set.add(String(m.Member_id));
      if (m.member_id) set.add(String(m.member_id));
      if (m.member_code) set.add(String(m.member_code));
    };

    addMemberKeysToSet(rootMember, visited);

    const getSearchKeysForMember = (m) =>
      Array.from(new Set([m.Member_id, m.member_id, m.member_code].filter(Boolean).map(String)));

    let frontierKeys = getSearchKeysForMember(rootMember);
    const rawLevels = [];
    const allMemberIds = new Set(getSearchKeysForMember(rootMember));

    for (let level = 1; level <= MAX_LEVELS; level++) {
      if (frontierKeys.length === 0) break;

      const nextMembers = await MemberModel.find({
        $or: [
          { Sponsor_code: { $in: frontierKeys } },
          { sponsor_id: { $in: frontierKeys } },
          { introducer: { $in: frontierKeys } },
        ],
      })
        .select(memberSelect)
        .lean();

      const uniqueNewMembers = [];
      const nextFrontier = [];

      for (const m of nextMembers) {
        const primaryId = String(m.Member_id || m.member_id || "");
        if (!primaryId || visited.has(primaryId)) continue;
        visited.add(primaryId);
        addMemberKeysToSet(m, visited);

        uniqueNewMembers.push(m);
        for (const k of getSearchKeysForMember(m)) {
          allMemberIds.add(k);
          nextFrontier.push(k);
        }
      }

      if (uniqueNewMembers.length === 0) break;

      rawLevels.push({ level, members: uniqueNewMembers });
      frontierKeys = Array.from(new Set(nextFrontier));
    }

    // Single batch queries for add-on packages, earned commissions, and Level ROI schedules
    const allIdsArray = Array.from(allMemberIds);
    const rootKeys = getSearchKeysForMember(rootMember);

    const [allAddons, earnedCommissions, levelRoiSchedules] = allIdsArray.length
      ? await Promise.all([
          AddOnPackageModel.find({
            member_id: { $in: allIdsArray },
            request_id: { $ne: "PRIMARY" },
            roi_status: { $ne: "Rejected" },
          })
            .select("member_id amount createdAt")
            .sort({ createdAt: -1 })
            .lean(),
          CommissionModel.find({
            beneficiary_id: { $in: rootKeys },
            source_id: { $in: allIdsArray },
            status: { $in: ["CREDITED", "Completed"] },
          })
            .select("source_id commission_amount")
            .lean(),
          LevelRoiScheduleModel.find({
            sponsor_id: { $in: rootKeys },
            from_member_id: { $in: allIdsArray },
          })
            .select("from_member_id daily_amount total_paid payout_count target_days")
            .lean(),
        ])
      : [[], [], []];

    const latestAddonByMember = new Map();
    for (const addon of allAddons) {
      const mId = String(addon.member_id || "");
      if (mId && !latestAddonByMember.has(mId)) {
        latestAddonByMember.set(mId, Number(addon.amount) || 0);
      }
    }

    const commissionBySource = new Map();
    for (const comm of earnedCommissions) {
      const srcId = String(comm.source_id || "");
      if (!srcId) continue;
      commissionBySource.set(
        srcId,
        Math.round(((commissionBySource.get(srcId) || 0) + (Number(comm.commission_amount) || 0)) * 100) / 100
      );
    }

    const roiBySource = new Map();
    for (const sch of levelRoiSchedules) {
      const srcId = String(sch.from_member_id || "");
      if (!srcId) continue;
      const existing = roiBySource.get(srcId) || { daily: 0, paid: 0, payoutCount: 0, targetDays: 100 };
      roiBySource.set(srcId, {
        daily: Math.round((existing.daily + (Number(sch.daily_amount) || 0)) * 100) / 100,
        paid: Math.round((existing.paid + (Number(sch.total_paid) || 0)) * 100) / 100,
        payoutCount: Math.max(existing.payoutCount, Number(sch.payout_count) || 0),
        targetDays: Number(sch.target_days) || existing.targetDays || 100,
      });
    }

    const normalizeStatus = (rawStatus) => {
      const s = String(rawStatus || "").toLowerCase();
      if (s === "active" || s === "approved") return "Active";
      if (s === "pending") return "Pending";
      return "Inactive";
    };

    const formatNode = (m, hierarchyLevel) => {
      const memberId = String(m.Member_id || m.member_id || "");
      const memberCode = m.member_code ? String(m.member_code) : "";
      const originalInvestment = Number(m.package_value) || Number(m.amount) || 0;
      const latestAddon =
        latestAddonByMember.get(memberId) ||
        latestAddonByMember.get(String(m.member_id || "")) ||
        0;
      const currentPackageAmount = latestAddon > 0 ? latestAddon : originalInvestment;

      const earnedComm =
        (commissionBySource.get(memberId) || 0) +
        (memberCode && memberCode !== memberId ? commissionBySource.get(memberCode) || 0 : 0);

      const roiInfo =
        roiBySource.get(memberId) ||
        (memberCode ? roiBySource.get(memberCode) : null) || {
          daily: 0,
          paid: 0,
          payoutCount: 0,
          targetDays: 100,
        };

      return {
        user_name: m.Name || m.name || "-",
        member_id: memberId,
        member_code: memberCode || memberId,
        original_investment: originalInvestment,
        current_package_amount: currentPackageAmount,
        earned_commission: Math.round(earnedComm * 100) / 100,
        daily_roi_rate: roiInfo.daily,
        earned_roi: roiInfo.paid,
        roi_payout_count: roiInfo.payoutCount,
        roi_target_days: roiInfo.targetDays,
        user_level: Number(m.level) || 0,
        hierarchy_level: hierarchyLevel,
        status: normalizeStatus(m.status),
        parent_id: m.sponsor_id || m.Sponsor_code || m.introducer || null,
        joined_at: m.Date_of_joining || null,
      };
    };

    const rootNode = formatNode(rootMember, 0);

    let totalDownlineUsers = 0;
    let totalDownlineOriginalInvestment = 0;

    const levels = rawLevels.map(({ level, members }) => {
      const formattedUsers = members.map((m) => formatNode(m, level));
      const levelInvestment = formattedUsers.reduce((sum, u) => sum + u.original_investment, 0);
      const levelEarnedCommission = Math.round(formattedUsers.reduce((sum, u) => sum + u.earned_commission, 0) * 100) / 100;
      const levelEarnedRoi = Math.round(formattedUsers.reduce((sum, u) => sum + u.earned_roi, 0) * 100) / 100;
      const levelDailyRoi = Math.round(formattedUsers.reduce((sum, u) => sum + u.daily_roi_rate, 0) * 100) / 100;
      const activeUsers = formattedUsers.filter((u) => u.status === "Active").length;

      totalDownlineUsers += formattedUsers.length;
      totalDownlineOriginalInvestment += levelInvestment;

      return {
        level,
        total_users: formattedUsers.length,
        active_users: activeUsers,
        total_original_investment: levelInvestment,
        total_earned_commission: levelEarnedCommission,
        total_earned_roi: levelEarnedRoi,
        total_daily_roi: levelDailyRoi,
        users: formattedUsers,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        root: rootNode,
        levels,
        summary: {
          total_downline_users: totalDownlineUsers,
          total_original_investment: totalDownlineOriginalInvestment,
          max_level: levels.length,
        },
      },
    });
  } catch (error) {
    console.error("Error in getUserDownlineHierarchy:", error);
    return res.status(500).json({
      success: false,
      message: "Server error",
      error: error.message,
    });
  }
};

module.exports = { getMultiLevelSponsorship, getUserDownlineHierarchy };