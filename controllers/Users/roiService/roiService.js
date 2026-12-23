const MemberModel = require("../../../models/Users/Member");
const AddOnPackageModel = require("../../../models/Packages/AddOnPackage");
const TransactionModel = require("../../../models/Transaction/Transaction");
const LevelRoiScheduleModel = require("../../../models/Packages/LevelRoiSchedule");
const PayoutModel = require("../../../models/Payout/Payout");
const moment = require("moment");

// Lock management for global ROI processing
let isROIProcessing = false;
let lastGlobalProcessTime = 0;
const GLOBAL_LOCK_TIMEOUT = 10 * 60 * 1000; // 10 minutes

/**
 * Process daily ROI / Daily Incentive for all eligible members (Primary & Add-on packages).
 * Payout rules:
 * - 0.50% daily of the package/invested amount (e.g., ₹1.5 daily for ₹300)
 * - Duration: 200 days (target: 200 payouts)
 * - 100% credited to Credits Wallet (ew_credit / wallet_balance)
 * 
 * @param {string|null} targetMemberId - Optional member ID to process specifically
 * @param {string|null} customToday - Optional custom date override (YYYY-MM-DD)
 */
const processDailyROI = async (targetMemberId = null, customToday = null) => {
    const now = Date.now();
    if (isROIProcessing && (now - lastGlobalProcessTime < GLOBAL_LOCK_TIMEOUT)) {
        console.log("⚠️ ROI processing is already running. Skipping concurrent run.");
        return { success: false, message: "ROI processing already in progress" };
    }

    isROIProcessing = true;
    lastGlobalProcessTime = now;

    const todayStr = customToday || moment().utcOffset("+05:30").format("YYYY-MM-DD");
    let processedCount = 0;
    let baseProcessedCount = 0;
    let addonProcessedCount = 0;
    let levelRoiProcessedCount = 0;

    try {
        console.log(`⏰ [Daily Incentive] Starting Daily Incentive distribution for date: ${todayStr}...`);

        // ─────────────────────────────────────────────────────────────
        // 1. PROCESS PRIMARY PACKAGES (Stored directly in MemberModel)
        // ─────────────────────────────────────────────────────────────
        const memberQuery = {
            package_value: { $gt: 0 },
            status: "active",
            roi_status: { $ne: "Completed" }
        };

        if (targetMemberId) {
            memberQuery.Member_id = targetMemberId;
        }

        const activeMembers = await MemberModel.find(memberQuery);
        // console.log(`🔍 [Daily Incentive] Found ${activeMembers.length} active members with primary packages.`);

        for (const member of activeMembers) {
            try {
                const pkgAmount = Number(member.package_value) || 0;
                if (pkgAmount <= 0) continue;

                // Non-Income package does not generate daily ROI / incentive
                if (member.is_non_income || String(member.spackage || "").toLowerCase().includes("non income") || String(member.spackage || "").toLowerCase().includes("nonincome")) {
                    continue;
                }

                const targetDays = Math.max(Number(member.roi_payout_target) || 0, 400);
                let currentCount = member.roi_payout_count || 0;

                if (currentCount >= targetDays) {
                    await MemberModel.updateOne(
                        { Member_id: member.Member_id },
                        { $set: { roi_status: "Completed" } }
                    );
                    continue;
                }

                // Determine investment date
                const investDateStr = member.roi_start_date || member.Date_of_joining || todayStr;
                if (!member.roi_start_date) {
                    await MemberModel.updateOne({ Member_id: member.Member_id }, { $set: { roi_start_date: investDateStr } });
                }
                const lastPayoutDateStr = member.roi_last_payout_date || null;

                // Calculate eligible dates to process (Catch-up logic)
                // Daily Incentive / ROI starts the NEXT DAY (tomorrow) after investment
                let dateCursor;
                if (!lastPayoutDateStr) {
                    dateCursor = moment(investDateStr, "YYYY-MM-DD").add(1, "days");
                } else {
                    dateCursor = moment(lastPayoutDateStr, "YYYY-MM-DD").add(1, "days");
                }

                const todayMoment = moment(todayStr, "YYYY-MM-DD");
                const daysToProcess = [];

                while (dateCursor.isSameOrBefore(todayMoment) && (currentCount + daysToProcess.length) < targetDays) {
                    daysToProcess.push(dateCursor.format("YYYY-MM-DD"));
                    dateCursor.add(1, "days");
                }

                if (daysToProcess.length === 0) {
                    continue;
                }

                // Dynamic daily payout based on level / schedule or default 0.50%
                let dailyTotalAmount = (member.roi_daily_amount && member.roi_daily_amount > 0)
                    ? Number(member.roi_daily_amount)
                    : Math.round(pkgAmount * 0.005 * 100) / 100;

                // Ensure total payout does not exceed 2x total target
                const totalTargetRoi = pkgAmount * 2;
                let currentPaid = Number(member.roi_total_paid) || 0;

                for (const payoutDate of daysToProcess) {
                    const remainingAllowed = Math.max(0, totalTargetRoi - currentPaid);
                    if (remainingAllowed <= 0) {
                        await MemberModel.updateOne(
                            { Member_id: member.Member_id },
                            { $set: { roi_status: "Completed" } }
                        );
                        break;
                    }

                    const actualDaily = Math.min(dailyTotalAmount, remainingAllowed);
                    const creditAmount = actualDaily;
                    const newCount = currentCount + 1;

                    // Idempotency: Prevent duplicate primary daily incentive on the same date
                    const existingDiTx = await TransactionModel.findOne({
                        member_id: member.Member_id,
                        transaction_type: "Daily Incentive",
                        transaction_date: payoutDate,
                        description: { $regex: /Daily Incentive/i }
                    });
                    if (existingDiTx) {
                        console.log(`⚠️ [Daily Incentive] Already credited for ${member.Member_id} on ${payoutDate}. Skipping duplicate.`);
                        await MemberModel.updateOne(
                            { Member_id: member.Member_id },
                            { $set: { roi_last_payout_date: payoutDate } }
                        );
                        continue;
                    }

                    const txId = `DI_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

                    const descText = `Daily Incentive (0.50% of ₹${pkgAmount}) - Day ${newCount}/${targetDays}`;

                    // Create transaction with 100% Vendor Wallet (vw_credit)
                    const dailyTx = new TransactionModel({
                        transaction_id: txId,
                        transaction_date: payoutDate,
                        member_id: member.Member_id,
                        Name: member.Name,
                        mobileno: member.mobileno,
                        description: descText,
                        transaction_type: "Daily Incentive",
                        vw_credit: creditAmount.toString(),
                        ew_credit: "0",
                        tw_credit: "0",
                        ew_debit: "0",
                        tw_debit: "0",
                        gross_amount: actualDaily.toString(),
                        net_amount: actualDaily.toString(),
                        status: "Completed",
                        benefit_type: "Daily Incentive",
                        reference_no: `DI-P-${member.Member_id}-${newCount}`
                    });

                    await dailyTx.save();

                    currentCount = newCount;
                    currentPaid += creditAmount;
                    baseProcessedCount++;
                    processedCount++;

                    // Update Member vendor wallet balance and ROI status
                    const isNowCompleted = currentCount >= targetDays || currentPaid >= totalTargetRoi;
                    await MemberModel.updateOne(
                        { Member_id: member.Member_id },
                        {
                            $inc: {
                                vendor_wallet: creditAmount,
                                roi_total_paid: creditAmount
                            },
                            $set: {
                                roi_payout_count: currentCount,
                                roi_last_payout_date: payoutDate,
                                roi_status: isNowCompleted ? "Completed" : "Active"
                            }
                        }
                    );

                    // console.log(`✅ [Daily Incentive] Credited Day ${newCount}/${targetDays} to ${member.Member_id} (Level ${member.level || 0}): Total ₹${actualDaily} Credits`);
                }

            } catch (memberErr) {
                console.error(`❌ [Daily Incentive] Error processing primary ROI for member ${member.Member_id}:`, memberErr.message);
            }
        }

        // ─────────────────────────────────────────────────────────────
        // 2. PROCESS ADD-ON PACKAGES (Stored in AddOnPackageModel)
        // ─────────────────────────────────────────────────────────────
        const addonQuery = {
            amount: { $gt: 0 },
            roi_status: { $ne: "Completed" }
        };

        if (targetMemberId) {
            addonQuery.member_id = targetMemberId;
        }

        const activeAddons = await AddOnPackageModel.find(addonQuery);
        // console.log(`🔍 [Daily Incentive] Found ${activeAddons.length} active add-on packages.`);

        for (const addon of activeAddons) {
            try {
                const pkgAmount = Number(addon.amount) || 0;
                if (pkgAmount <= 0) continue;

                const targetDays = Math.max(Number(addon.roi_payout_target) || 0, 400);
                let currentCount = addon.roi_payout_count || 0;

                if (currentCount >= targetDays) {
                    await AddOnPackageModel.updateOne(
                        { _id: addon._id },
                        { $set: { roi_status: "Completed" } }
                    );
                    continue;
                }

                const member = await MemberModel.findOne({ Member_id: addon.member_id });
                if (!member) continue;

                const investDateStr = addon.roi_start_date || (addon.createdAt ? moment(addon.createdAt).utcOffset("+05:30").format("YYYY-MM-DD") : todayStr);
                if (!addon.roi_start_date) {
                    await AddOnPackageModel.updateOne({ _id: addon._id }, { $set: { roi_start_date: investDateStr } });
                }
                const lastPayoutDateStr = addon.roi_last_payout_date || null;

                // Daily Incentive / ROI starts the NEXT DAY (tomorrow) after investment
                let dateCursor;
                if (!lastPayoutDateStr) {
                    dateCursor = moment(investDateStr, "YYYY-MM-DD").add(1, "days");
                } else {
                    dateCursor = moment(lastPayoutDateStr, "YYYY-MM-DD").add(1, "days");
                }

                const todayMoment = moment(todayStr, "YYYY-MM-DD");
                const daysToProcess = [];

                while (dateCursor.isSameOrBefore(todayMoment) && (currentCount + daysToProcess.length) < targetDays) {
                    daysToProcess.push(dateCursor.format("YYYY-MM-DD"));
                    dateCursor.add(1, "days");
                }

                if (daysToProcess.length === 0) {
                    continue;
                }

                const dailyTotalAmount = Math.round(pkgAmount * 0.005 * 100) / 100;
                const creditAmount = dailyTotalAmount;

                for (const payoutDate of daysToProcess) {
                    const newCount = currentCount + 1;

                    // Idempotency: Prevent duplicate add-on daily incentive on the same date
                    const existingAddonTx = await TransactionModel.findOne({
                        member_id: addon.member_id,
                        transaction_type: "Daily Incentive",
                        transaction_date: payoutDate,
                        reference_no: new RegExp(`DI-A-${addon.package_id}`, 'i')
                    });
                    if (existingAddonTx) {
                        console.log(`⚠️ [Add-On Daily Incentive] Already credited for ${addon.package_id} on ${payoutDate}. Skipping duplicate.`);
                        await AddOnPackageModel.updateOne(
                            { package_id: addon.package_id },
                            { $set: { roi_last_payout_date: payoutDate } }
                        );
                        continue;
                    }

                    const txId = `DI_A_${Date.now()}_${Math.floor(Math.random() * 10000)}`;

                    const dailyTx = new TransactionModel({
                        transaction_id: txId,
                        transaction_date: payoutDate,
                        member_id: addon.member_id,
                        Name: member.Name,
                        mobileno: member.mobileno,
                        description: `Daily Incentive (0.50% of ₹${pkgAmount} Add-on) - Day ${newCount}/${targetDays}`,
                        transaction_type: "Daily Incentive",
                        vw_credit: creditAmount.toString(),
                        ew_credit: "0",
                        tw_credit: "0",
                        ew_debit: "0",
                        tw_debit: "0",
                        gross_amount: dailyTotalAmount.toString(),
                        net_amount: dailyTotalAmount.toString(),
                        status: "Completed",
                        benefit_type: "Daily Incentive",
                        reference_no: `DI-A-${addon.package_id}-${newCount}`
                    });

                    await dailyTx.save();

                    currentCount = newCount;
                    addonProcessedCount++;
                    processedCount++;

                    const isNowCompleted = currentCount >= targetDays;

                    // Update AddOn Package record
                    await AddOnPackageModel.updateOne(
                        { _id: addon._id },
                        {
                            $set: {
                                roi_payout_count: currentCount,
                                roi_last_payout_date: payoutDate,
                                roi_status: isNowCompleted ? "Completed" : "Active"
                            }
                        }
                    );

                    // Credit Member vendor wallet
                    await MemberModel.updateOne(
                        { Member_id: addon.member_id },
                        {
                            $inc: {
                                vendor_wallet: creditAmount
                            }
                        }
                    );

                    // console.log(`✅ [Daily Incentive] Credited Addon Day ${newCount}/${targetDays} to ${addon.member_id}: Total ₹${dailyTotalAmount} Credits`);
                }

            } catch (addonErr) {
                console.error(`❌ [Daily Incentive] Error processing addon ROI for ${addon.package_id}:`, addonErr.message);
            }
        }

        // ─────────────────────────────────────────────────────────────
        // 3. PROCESS 100-DAY LEVEL ROI SCHEDULES (NO CONDITIONS - EVERY UPLINE EARNS)
        // ─────────────────────────────────────────────────────────────
        const levelRoiQuery = {
            status: "Active",
            daily_amount: { $gt: 0 }
        };

        if (targetMemberId) {
            levelRoiQuery.sponsor_id = targetMemberId;
        }

        const activeSchedules = await LevelRoiScheduleModel.find(levelRoiQuery).lean();
        // Batch pre-fetch sponsors, source vendors, and existing Level Daily ROI transactions
        // to avoid thousands of sequential DB roundtrips during cron catch-up.
        const lroiMemberMap = new Map();
        const allCandidateDates = new Set();
        const schedulePlans = [];

        if (activeSchedules.length > 0) {
            const memberIdSet = new Set();
            const todayMoment = moment(todayStr, "YYYY-MM-DD");

            for (const schedule of activeSchedules) {
                const targetDays = schedule.target_days || 100;
                const currentCount = schedule.payout_count || 0;

                if (currentCount >= targetDays) {
                    await LevelRoiScheduleModel.updateOne(
                        { schedule_id: schedule.schedule_id },
                        { $set: { status: "Completed" } }
                    );
                    continue;
                }

                const startDateStr = schedule.start_date || todayStr;
                const lastPayoutDateStr = schedule.last_payout_date || null;
                let dateCursor = !lastPayoutDateStr
                    ? moment(startDateStr, "YYYY-MM-DD").add(1, "days")
                    : moment(lastPayoutDateStr, "YYYY-MM-DD").add(1, "days");

                const daysToProcess = [];
                while (dateCursor.isSameOrBefore(todayMoment) && (currentCount + daysToProcess.length) < targetDays) {
                    const dStr = dateCursor.format("YYYY-MM-DD");
                    daysToProcess.push(dStr);
                    allCandidateDates.add(dStr);
                    dateCursor.add(1, "days");
                }

                if (daysToProcess.length === 0) continue;

                if (schedule.sponsor_id) memberIdSet.add(schedule.sponsor_id);
                if (schedule.from_member_id) memberIdSet.add(schedule.from_member_id);
                schedulePlans.push({ schedule, daysToProcess, targetDays });
            }

            if (memberIdSet.size > 0) {
                const memberIdsArr = Array.from(memberIdSet);
                const preloadedMembers = await MemberModel.find({
                    $or: [
                        { Member_id: { $in: memberIdsArr } },
                        { member_id: { $in: memberIdsArr } }
                    ]
                }).select("Member_id member_id member_code Name name mobileno contactno status level").lean();

                for (const m of preloadedMembers) {
                    if (m.Member_id) lroiMemberMap.set(m.Member_id, m);
                    if (m.member_id) lroiMemberMap.set(m.member_id, m);
                }
            }
        }

        const existingLroiKeySet = new Set();
        if (schedulePlans.length > 0 && allCandidateDates.size > 0) {
            const existingLroiTxs = await TransactionModel.find({
                transaction_type: "Level Daily ROI",
                transaction_date: { $in: Array.from(allCandidateDates) }
            }).select("member_id related_member_id level transaction_date").lean();

            for (const tx of existingLroiTxs) {
                existingLroiKeySet.add(`${tx.member_id}:${tx.related_member_id}:${tx.level}:${tx.transaction_date}`);
            }
        }

        const lroiTxDocs = [];
        const lroiPayoutDocs = [];
        const lroiWalletIncMap = new Map();
        const lroiScheduleBulkOps = [];

        for (const { schedule, daysToProcess, targetDays } of schedulePlans) {
            try {
                let currentCount = schedule.payout_count || 0;

                const sponsor = lroiMemberMap.get(schedule.sponsor_id);
                if (!sponsor || String(sponsor.status || "").toLowerCase() !== "active") {
                    console.log(`⚠️ Sponsor ${schedule.sponsor_id} inactive or not found. Skipping schedule ${schedule.schedule_id}.`);
                    continue;
                }

                const dailyAmount = Number(schedule.daily_amount) || 0;
                const totalTarget = Number(schedule.total_amount) || (dailyAmount * targetDays);
                let currentPaid = Number(schedule.total_paid) || 0;

                const sourceVendor = lroiMemberMap.get(schedule.from_member_id);
                const sourceCode = schedule.from_member_code || sourceVendor?.member_code || schedule.from_member_id;

                let scheduleUpdated = false;
                let latestPayoutDate = schedule.last_payout_date || null;
                let latestSyncedDate = null;
                let isScheduleDone = false;

                for (const payoutDate of daysToProcess) {
                    const remainingAllowed = Math.max(0, totalTarget - currentPaid);
                    if (remainingAllowed <= 0) {
                        isScheduleDone = true;
                        lroiScheduleBulkOps.push({
                            updateOne: {
                                filter: { schedule_id: schedule.schedule_id },
                                update: { $set: { status: "Completed" } }
                            }
                        });
                        break;
                    }

                    const actualDaily = Math.min(dailyAmount, remainingAllowed);
                    const newCount = currentCount + 1;

                    // Idempotency: Prevent duplicate Level Daily ROI from the same member to same sponsor on the same date
                    const lroiKey = `${schedule.sponsor_id}:${schedule.from_member_id}:${schedule.level}:${payoutDate}`;
                    if (existingLroiKeySet.has(lroiKey)) {
                        console.log(`⚠️ [Level Daily ROI] Payout already recorded for ${schedule.sponsor_id} from ${schedule.from_member_id} on ${payoutDate}. Skipping duplicate.`);
                        latestSyncedDate = payoutDate;
                        continue;
                    }
                    existingLroiKeySet.add(lroiKey);

                    const txId = `LROI_${Date.now()}_${lroiTxDocs.length}_${Math.floor(Math.random() * 10000)}`;
                    const descText = `Level ${schedule.level} Vendor Level Benefits (₹${actualDaily}/day) - Day ${newCount}/${targetDays} from Vendor ${sourceCode}`;

                    // 1. Queue Transaction (vw_credit sale value / vendor wallet balance)
                    lroiTxDocs.push({
                        transaction_id: txId,
                        transaction_date: payoutDate,
                        member_id: schedule.sponsor_id,
                        Name: sponsor.Name || sponsor.name,
                        mobileno: sponsor.mobileno || sponsor.contactno,
                        description: descText,
                        transaction_type: "Level Daily ROI",
                        benefit_type: "Vendor Level Benefits",
                        level: schedule.level,
                        related_member_id: schedule.from_member_id,
                        vw_credit: String(actualDaily),
                        ew_credit: "0",
                        ew_debit: "0",
                        net_amount: actualDaily,
                        gross_amount: actualDaily,
                        status: "Completed",
                        reference_no: schedule.schedule_id
                    });

                    // 2. Queue Payout record
                    lroiPayoutDocs.push({
                        payout_id: Date.now() + lroiPayoutDocs.length * 1000 + Math.floor(Math.random() * 1000),
                        date: moment(payoutDate, "YYYY-MM-DD").toDate(),
                        memberId: schedule.sponsor_id,
                        payout_type: `Level ${schedule.level} Vendor Level Benefits (100 Days)`,
                        ref_no: schedule.schedule_id,
                        amount: actualDaily,
                        count: newCount,
                        days: targetDays,
                        level: schedule.level,
                        sponsored_member_id: schedule.from_member_id,
                        sponsor_id: schedule.sponsor_id,
                        status: "Approved",
                        description: descText
                    });

                    // 3. Aggregate Sponsor Sale Value Wallet (vendor_wallet) increment
                    lroiWalletIncMap.set(
                        schedule.sponsor_id,
                        Math.round(((lroiWalletIncMap.get(schedule.sponsor_id) || 0) + actualDaily) * 100) / 100
                    );

                    currentPaid += actualDaily;
                    currentCount = newCount;
                    latestPayoutDate = payoutDate;
                    scheduleUpdated = true;
                    levelRoiProcessedCount++;
                    processedCount++;

                    isScheduleDone = currentCount >= targetDays || currentPaid >= totalTarget;
                    if (isScheduleDone) break;
                }

                // 4. Queue Schedule update once per schedule
                if (scheduleUpdated) {
                    lroiScheduleBulkOps.push({
                        updateOne: {
                            filter: { schedule_id: schedule.schedule_id },
                            update: {
                                $set: {
                                    payout_count: currentCount,
                                    total_paid: Math.round(currentPaid * 100) / 100,
                                    last_payout_date: latestPayoutDate,
                                    status: isScheduleDone ? "Completed" : "Active"
                                }
                            }
                        }
                    });
                } else if (latestSyncedDate) {
                    lroiScheduleBulkOps.push({
                        updateOne: {
                            filter: { schedule_id: schedule.schedule_id },
                            update: { $set: { last_payout_date: latestSyncedDate } }
                        }
                    });
                }
            } catch (scheduleErr) {
                console.error(`❌ [Level Daily ROI] Error preparing schedule ${schedule.schedule_id}:`, scheduleErr.message);
            }
        }

        // Flush all Level Daily ROI DB writes in bulk
        const lroiWriteTasks = [];
        if (lroiTxDocs.length > 0) {
            lroiWriteTasks.push(TransactionModel.insertMany(lroiTxDocs, { ordered: false }));
        }
        if (lroiPayoutDocs.length > 0) {
            lroiWriteTasks.push(PayoutModel.insertMany(lroiPayoutDocs, { ordered: false }));
        }
        if (lroiWalletIncMap.size > 0) {
            const memberBulkOps = Array.from(lroiWalletIncMap.entries()).map(([sponsorId, incAmount]) => ({
                updateOne: {
                    filter: { $or: [{ Member_id: sponsorId }, { member_id: sponsorId }] },
                    update: { $inc: { vendor_wallet: incAmount } }
                }
            }));
            lroiWriteTasks.push(MemberModel.bulkWrite(memberBulkOps, { ordered: false }));
        }
        if (lroiScheduleBulkOps.length > 0) {
            lroiWriteTasks.push(LevelRoiScheduleModel.bulkWrite(lroiScheduleBulkOps, { ordered: false }));
        }
        if (lroiWriteTasks.length > 0) {
            await Promise.all(lroiWriteTasks);
        }

        console.log(`🎉 [Daily Incentive] Completed processing: ${processedCount} payouts (${baseProcessedCount} primary, ${addonProcessedCount} addon, ${levelRoiProcessedCount} level ROI).`);

        return {
            success: true,
            baseProcessedCount,
            addonProcessedCount,
            levelRoiProcessedCount,
            processedCount,
            message: `Processed ${processedCount} Daily Incentive payouts successfully.`
        };

    } catch (globalErr) {
        console.error("❌ [Daily Incentive] Global ROI processing error:", globalErr.message);
        return { success: false, error: globalErr.message };
    } finally {
        isROIProcessing = false;
    }
};

/**
 * Process ROI for a single member on demand
 */
const processMemberROI = async (member) => {
    return processDailyROI(member.Member_id);
};

/**
 * Process ROI for a single Add-On package on demand
 */
const processAddOnROI = async (addon, member) => {
    return processDailyROI(member?.Member_id || addon.member_id);
};

module.exports = { processDailyROI, processMemberROI, processAddOnROI };
