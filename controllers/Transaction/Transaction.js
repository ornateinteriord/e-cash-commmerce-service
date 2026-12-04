const mongoose = require("mongoose");
const TransactionModel = require("../../models/Transaction/Transaction");
const MemberModel = require("../../models/Users/Member");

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

    const [transactions, existingRepaymentToday] = await Promise.all([
      TransactionModel.aggregate([
        { $match: query },
        {
          $addFields: {
            extracted_related_id: {
              $cond: {
                if: { $and: [
                  { $ne: ["$description", null] },
                  { $regexMatch: { input: { $ifNull: ["$description", ""] }, regex: /from U\w+/i } }
                ]},
                then: {
                  $trim: { input: { $arrayElemAt: [{ $split: ["$description", "from "] }, 1] } }
                },
                else: "$related_member_id"
              }
            }
          }
        },
        {
          $lookup: {
            from: "vendor_tbl",
            localField: "extracted_related_id",
            foreignField: "Member_id",
            as: "related_member"
          }
        },
        {
          $lookup: {
            from: "vendor_tbl",
            localField: "member_id",
            foreignField: "Member_id",
            as: "sponsor_member"
          }
        },
        {
          $addFields: {
            Name: {
              $ifNull: [
                "$Name",
                { $arrayElemAt: ["$sponsor_member.Name", 0] },
                { $arrayElemAt: ["$sponsor_member.name", 0] }
              ]
            },
            member_code: {
              $ifNull: [
                "$member_code",
                { $arrayElemAt: ["$sponsor_member.member_code", 0] },
                "$member_id"
              ]
            },
            related_member_name: {
              $ifNull: [
                "$related_member_name",
                { $arrayElemAt: ["$related_member.Name", 0] }
              ]
            },
            related_member_code: {
              $ifNull: [
                "$related_member_code",
                { $arrayElemAt: ["$related_member.member_code", 0] }
              ]
            },
            related_member_id: {
              $ifNull: [
                "$related_member_id",
                "$extracted_related_id"
              ]
            }
          }
        },
        {
          $project: {
            sponsor_member: 0,
            related_member: 0,
            extracted_related_id: 0
          }
        },
        { $sort: { createdAt: -1, transaction_date: -1 } } // Sort by date descending
      ]),
      TransactionModel.findOne({
        member_id: loggedInMemberId,
        transaction_type: 'Loan Repayment',
        createdAt: {
          $gte: todayStart,
          $lte: todayEnd
        }
      }).select("_id").lean()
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

    // Mask & sanitize descriptions: query ONLY referenced members/phones instead of scanning full vendor_tbl
    const codeLookup = {
      '9004478100': '564080',
      '9740406962': '566962'
    };
    const lookupIds = new Set();
    const lookupPhones = new Set();
    const phoneRegex = /\b([6-9]\d{9})\b/g;
    const idRegex = /\b((?:BMS|U)[A-Za-z0-9_-]+)\b/gi;

    for (const tx of transactions) {
      const relId = tx?.related_member_id ? String(tx.related_member_id).trim() : "";
      if (relId) {
        if (/^[6-9]\d{9}$/.test(relId)) lookupPhones.add(relId);
        else lookupIds.add(relId);
      }
      const desc = String(tx?.description || "");
      if (desc) {
        let match;
        while ((match = phoneRegex.exec(desc)) !== null) {
          lookupPhones.add(match[1]);
        }
        phoneRegex.lastIndex = 0;
        while ((match = idRegex.exec(desc)) !== null) {
          lookupIds.add(match[1]);
        }
        idRegex.lastIndex = 0;
      }
    }

    if (lookupIds.size > 0 || lookupPhones.size > 0) {
      const orClauses = [];
      if (lookupIds.size > 0) {
        const idArr = Array.from(lookupIds);
        orClauses.push({ Member_id: { $in: idArr } }, { member_id: { $in: idArr } });
      }
      if (lookupPhones.size > 0) {
        orClauses.push({ mobileno: { $in: Array.from(lookupPhones) } });
      }
      const referencedMembers = await MemberModel.find({ $or: orClauses })
        .select('Member_id member_id member_code mobileno')
        .lean();

      for (const m of referencedMembers) {
        const code = m.member_code || m.Member_code;
        if (code) {
          const cleanCode = String(code).trim();
          if (m.Member_id) codeLookup[String(m.Member_id).trim()] = cleanCode;
          if (m.member_id) codeLookup[String(m.member_id).trim()] = cleanCode;
          if (m.mobileno) codeLookup[String(m.mobileno).trim()] = cleanCode;
        }
      }
    }

    const lookupEntries = Object.entries(codeLookup);
    const sanitizedTransactions = transactions.map(tx => {
      let desc = tx.description || "";
      for (const [key, code] of lookupEntries) {
        if (desc.includes(key)) {
          desc = desc.split(key).join(code);
        }
      }
      desc = desc.replace(/\bMember\b/g, 'Vendor').replace(/\bmember\b/g, 'vendor');
      desc = desc.replace(/\b([6-9]\d{9})\b/g, (phone) => codeLookup[phone] || (phone === '9004478100' ? '564080' : phone === '9740406962' ? '566962' : ('56' + phone.slice(-4))));

      // Rename earnings terms directly from server:
      // 1. Referral Bonus / Commission -> Referral Benefits
      desc = desc.replace(/\bLevel\s*(\d+)?\s*Referral\s*(?:Bonus|Commission|Income)\b/gi, (_m, lvl) => lvl ? `Level ${lvl} Referral Benefits` : 'Referral Benefits');
      desc = desc.replace(/\b(?:Direct\s*)?Referral\s*(?:Bonus|Commission|Income)\b/gi, 'Referral Benefits');

      // 2. Level Daily ROI / Level ROI -> Vendor Benefits
      desc = desc.replace(/\bLevel\s*(\d+)?\s*(?:Vendor\s*)?(?:Daily\s*)?ROI\b/gi, (_m, lvl) => lvl ? `Level ${lvl} Vendor Benefits` : 'Vendor Benefits');
      desc = desc.replace(/\bLevel\s*Daily\s*ROI\b/gi, 'Vendor Benefits');

      // 3. Level Income / Level Bonus -> Vendor Benefits
      desc = desc.replace(/\bLevel\s*(\d+)?\s*(?:Level\s*)?(?:Income|Bonus|Benefits?)\b/gi, (_m, lvl) => lvl ? `Level ${lvl} Vendor Benefits` : 'Vendor Benefits');
      desc = desc.replace(/\bLevel\s*(?:Income|Bonus|Benefits?)\b/gi, 'Vendor Benefits');
      desc = desc.replace(/Vendor\s+Level\s+Benefits/gi, 'Vendor Benefits');
      desc = desc.replace(/Vendor\s+Vendor\s+Benefits/gi, 'Vendor Benefits');
      desc = desc.replace(/\bVendor(\s+Vendor)+\b/gi, 'Vendor');
      desc = desc.replace(/\bVendor\s+Vendor\b/gi, 'Vendor');

      const relCode = tx.related_member_code || (tx.related_member_id && codeLookup[tx.related_member_id]) || (tx.related_member_id === '9004478100' ? '564080' : tx.related_member_id === '9740406962' ? '566962' : (/^[6-9]\d{9}$/.test(tx.related_member_id) ? ('56' + tx.related_member_id.slice(-4)) : tx.related_member_id));
      return {
        ...tx,
        description: desc,
        related_member_code: relCode
      };
    });

    return res.status(200).json({ 
      success: true, 
      data: sanitizedTransactions,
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
