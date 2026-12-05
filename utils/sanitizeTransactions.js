const MemberModel = require("../models/Users/Member");

const STATIC_CODE_FALLBACK = {
  "9004478100": "564080",
  "9740406962": "566962",
};

const formatPhoneFallback = (val) => {
  if (!val) return val;
  const s = String(val).trim();
  if (STATIC_CODE_FALLBACK[s]) return STATIC_CODE_FALLBACK[s];
  if (/^[6-9]\d{9}$/.test(s)) return `56${s.slice(-4)}`;
  return s;
};

/**
 * Batch-enriches transactions with sanitized descriptions and source vendor Name & Code
 * using a single targeted $in query on vendor_tbl (zero N+1 queries).
 */
const sanitizeTxList = async (txList) => {
  if (!Array.isArray(txList) || !txList.length) return txList;

  const codeLookup = { ...STATIC_CODE_FALLBACK };
  const nameLookup = {};

  const lookupIds = new Set();
  const lookupCodes = new Set();
  const lookupPhones = new Set();

  const phoneRegex = /\b([6-9]\d{9})\b/g;
  const idRegex = /\b((?:BMS|U)[A-Za-z0-9_-]+)\b/gi;
  const codeRegex = /\b(5\d{5})\b/g;
  const fromTokenRegex = /from\s+(?:vendor|member)?\s*([A-Za-z0-9_-]+)/i;

  const collectToken = (token) => {
    if (!token) return;
    const clean = String(token).trim();
    if (!clean) return;
    if (/^[6-9]\d{9}$/.test(clean)) lookupPhones.add(clean);
    else if (/^\d{5,8}$/.test(clean)) lookupCodes.add(clean);
    else lookupIds.add(clean);
  };

  for (const item of txList) {
    const tx = item?._doc ? item._doc : item;
    if (!tx) continue;

    collectToken(tx.related_member_id);
    collectToken(tx.related_member_code);
    collectToken(tx.from_member_id);
    collectToken(tx.sender_id);
    collectToken(tx.member_id_from);
    collectToken(tx.member_id);
    collectToken(tx.member_code);

    const desc = String(tx.description || "");
    if (desc) {
      let match;
      while ((match = phoneRegex.exec(desc)) !== null) lookupPhones.add(match[1]);
      phoneRegex.lastIndex = 0;

      while ((match = idRegex.exec(desc)) !== null) lookupIds.add(match[1]);
      idRegex.lastIndex = 0;

      while ((match = codeRegex.exec(desc)) !== null) lookupCodes.add(match[1]);
      codeRegex.lastIndex = 0;

      const fromMatch = fromTokenRegex.exec(desc);
      if (fromMatch && fromMatch[1]) collectToken(fromMatch[1]);
    }
  }

  if (lookupIds.size > 0 || lookupCodes.size > 0 || lookupPhones.size > 0) {
    const orClauses = [];
    if (lookupIds.size > 0) {
      const idArr = Array.from(lookupIds);
      orClauses.push({ Member_id: { $in: idArr } }, { member_id: { $in: idArr } });
    }
    if (lookupCodes.size > 0) {
      const codeArr = Array.from(lookupCodes);
      orClauses.push(
        { member_code: { $in: codeArr } },
        { Member_id: { $in: codeArr } },
        { member_id: { $in: codeArr } }
      );
    }
    if (lookupPhones.size > 0) {
      orClauses.push({ mobileno: { $in: Array.from(lookupPhones) } });
    }

    const referencedMembers = await MemberModel.find({ $or: orClauses })
      .select("Name name Member_id member_id member_code Member_code mobileno")
      .lean();

    for (const m of referencedMembers) {
      const code = m.member_code || m.Member_code || m.Member_id || m.member_id;
      const memberName = m.Name || m.name || "";
      const keys = [m.Member_id, m.member_id, m.member_code, m.Member_code, m.mobileno];

      for (const k of keys) {
        if (!k) continue;
        const cleanKey = String(k).trim();
        if (code) codeLookup[cleanKey] = String(code).trim();
        if (memberName) nameLookup[cleanKey] = String(memberName).trim();
      }
    }
  }

  const lookupEntries = Object.entries(codeLookup);

  return txList.map((item) => {
    const tx = item?._doc ? { ...item._doc } : { ...item };
    const rawDesc = String(tx.description || "");
    let desc = rawDesc;

    for (const [key, code] of lookupEntries) {
      if (desc.includes(key)) {
        desc = desc.split(key).join(code);
      }
    }
    desc = desc.replace(/\bMember\b/g, "Vendor").replace(/\bmember\b/g, "vendor");
    desc = desc.replace(/\b([6-9]\d{9})\b/g, (phone) => formatPhoneFallback(phone));

    // Rename earnings terms directly from server
    desc = desc.replace(
      /\bLevel\s*(\d+)?\s*Referral\s*(?:Bonus|Commission|Income)\b/gi,
      (_m, lvl) => (lvl ? `Level ${lvl} Referral Benefits` : "Referral Benefits")
    );
    desc = desc.replace(/\b(?:Direct\s*)?Referral\s*(?:Bonus|Commission|Income)\b/gi, "Referral Benefits");

    desc = desc.replace(
      /\bLevel\s*(\d+)?\s*(?:Vendor\s*)?(?:Daily\s*)?ROI\b/gi,
      (_m, lvl) => (lvl ? `Level ${lvl} Vendor Benefits` : "Vendor Benefits")
    );
    desc = desc.replace(/\bLevel\s*Daily\s*ROI\b/gi, "Vendor Benefits");

    desc = desc.replace(
      /\bLevel\s*(\d+)?\s*(?:Level\s*)?(?:Income|Bonus|Benefits?)\b/gi,
      (_m, lvl) => (lvl ? `Level ${lvl} Vendor Benefits` : "Vendor Benefits")
    );
    desc = desc.replace(/\bLevel\s*(?:Income|Bonus|Benefits?)\b/gi, "Vendor Benefits");
    desc = desc.replace(/Vendor\s+Level\s+Benefits/gi, "Vendor Benefits");
    desc = desc.replace(/Vendor\s+Vendor\s+Benefits/gi, "Vendor Benefits");
    desc = desc.replace(/\bVendor(\s+Vendor)+\b/gi, "Vendor");
    desc = desc.replace(/\bVendor\s+Vendor\b/gi, "Vendor");

    // Resolve source vendor key (related_member_id > from_member_id > sender_id > extracted from description > self member_id)
    const fromMatch = fromTokenRegex.exec(rawDesc);
    const extractedFromRaw = fromMatch && fromMatch[1] ? fromMatch[1].trim() : "";
    const rawSourceKey = String(
      tx.related_member_id ||
        tx.from_member_id ||
        tx.sender_id ||
        tx.member_id_from ||
        tx.related_member_code ||
        extractedFromRaw ||
        ""
    ).trim();

    const ownerKey = String(tx.member_id || "").trim();
    const ownerName = tx.Name || (ownerKey && nameLookup[ownerKey]) || "";
    const ownerCode = tx.member_code || (ownerKey && codeLookup[ownerKey]) || ownerKey;

    let relCode = tx.related_member_code || "";
    if (!relCode && rawSourceKey) {
      relCode = codeLookup[rawSourceKey] || formatPhoneFallback(rawSourceKey);
    }
    if (!relCode && ownerCode) {
      relCode = ownerCode;
    }

    let relName = tx.related_member_name || "";
    if (!relName && rawSourceKey) {
      relName = nameLookup[rawSourceKey] || (relCode && nameLookup[relCode]) || "";
    }
    if (!relName && !rawSourceKey && ownerName) {
      relName = ownerName;
    }

    return {
      ...tx,
      Name: ownerName || tx.Name,
      member_code: ownerCode || tx.member_code,
      description: desc,
      related_member_id: tx.related_member_id || rawSourceKey || ownerKey || undefined,
      related_member_code: relCode || undefined,
      related_member_name: relName || undefined,
    };
  });
};

module.exports = { sanitizeTxList };
