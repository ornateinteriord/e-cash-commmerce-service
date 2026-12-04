/**
 * Unified N-wallet registry for the 4 active wallets used in Admin & User Dashboards.
 */
// const DEDUCTION_RATE = 0.05; // 5% standard withdrawal deduction
const DEDUCTION_RATE = 0; // 5% standard withdrawal deduction temporarily disabled

const WALLET_REGISTRY = {
  vendor_wallet: {
    key: "vendor_wallet",
    label: "Vendor (Sale Value) Wallet",
    debitField: "vw_debit",
    transactionType: "Vendor Withdrawal",
  },
  earning_wallet: {
    key: "earning_wallet",
    label: "Earning Wallet",
    debitField: "ew_debit",
    transactionType: "Earning Withdrawal",
  },
  wallet_balance: {
    key: "wallet_balance",
    label: "Main / Deposit Wallet",
    debitField: "ew_debit",
    transactionType: "Main Wallet Withdrawal",
  },
  product_level_wallet: {
    key: "product_level_wallet",
    label: "Product Level Wallet",
    debitField: "ew_debit",
    transactionType: "Product Level Withdrawal",
  },
};

const roundMoney = (val) => Math.round((Number(val) || 0) * 100) / 100;

const classifyWithdrawalWallet = (tx) => {
  const type = String(tx?.transaction_type || "").toLowerCase();
  const desc = String(tx?.description || "").toLowerCase();

  if (type.includes("product level") || desc.includes("product level")) {
    return WALLET_REGISTRY.product_level_wallet;
  }
  if (
    type.includes("earning withdrawal") ||
    desc.includes("earning wallet") ||
    desc.includes("earning withdrawal") ||
    (type.includes("earning") && !desc.includes("sale value") && !desc.includes("vendor wallet"))
  ) {
    return WALLET_REGISTRY.earning_wallet;
  }
  if (
    type.includes("vendor withdrawal") ||
    desc.includes("vendor wallet") ||
    desc.includes("sale value") ||
    parseFloat(tx?.vw_debit || 0) > 0 ||
    (type.includes("vendor") && !desc.includes("earning"))
  ) {
    return WALLET_REGISTRY.vendor_wallet;
  }
  return WALLET_REGISTRY.wallet_balance;
};

const extractWithdrawalGross = (tx) => {
  return roundMoney(
    parseFloat(tx?.gross_amount) ||
      parseFloat(tx?.vw_debit) ||
      parseFloat(tx?.ew_debit) ||
      parseFloat(tx?.withdrawal_amount) ||
      parseFloat(tx?.amount) ||
      0
  );
};

module.exports = {
  DEDUCTION_RATE,
  WALLET_REGISTRY,
  roundMoney,
  classifyWithdrawalWallet,
  extractWithdrawalGross,
};
