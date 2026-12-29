const crypto = require('crypto');

// NewebPay MPG v2.0 payment gateway integration
// Docs: https://www.newebpay.com/website/Page/content/download_api

// account: 1（預設，總店/第一組）或 2（分店專用，見 NEWEBPAY_*_2 環境變數）。
// 第二組沒設定就會是空字串，呼叫端（createOrderParams）會在那之前就先擋掉。
const getCfg = (account = 1) => {
  const suffix = account === 2 ? '_2' : '';
  return {
    MerchantID: process.env[`NEWEBPAY_MERCHANT_ID${suffix}`] || '',
    HashKey:    process.env[`NEWEBPAY_HASH_KEY${suffix}`]    || '',
    HashIV:     process.env[`NEWEBPAY_HASH_IV${suffix}`]     || '',
    apiUrl: process.env.NEWEBPAY_TEST === 'false'
      ? 'https://core.newebpay.com/MPG/mpg_gateway'
      : 'https://ccore.newebpay.com/MPG/mpg_gateway'
  };
};

// 後台檢查「第二組帳號是否已設定」用，不回傳任何密鑰內容
function isAccountConfigured(account) {
  const cfg = getCfg(account);
  return !!(cfg.MerchantID && cfg.HashKey && cfg.HashIV);
}

// AES-256-CBC encrypt → hex output (PKCS7 padding)
function aesEncrypt(plaintext, key, iv) {
  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    Buffer.from(key, 'utf8'),
    Buffer.from(iv, 'utf8')
  );
  return cipher.update(plaintext, 'utf8', 'hex') + cipher.final('hex');
}

// AES-256-CBC decrypt from hex (zero-pad tolerant)
function aesDecrypt(hex, key, iv) {
  const decipher = crypto.createDecipheriv(
    'aes-256-cbc',
    Buffer.from(key, 'utf8'),
    Buffer.from(iv, 'utf8')
  );
  decipher.setAutoPadding(false);
  const buf = Buffer.concat([
    decipher.update(Buffer.from(hex, 'hex')),
    decipher.final()
  ]);
  // Trim PKCS7 / zero padding and stray control chars
  return buf.toString('utf8').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+$/g, '').trim();
}

// SHA-256 of "HashKey=KEY&tradeInfo&HashIV=IV", uppercase hex
function genTradeSha(tradeInfo, key, iv) {
  const str = `HashKey=${key}&${tradeInfo}&HashIV=${iv}`;
  return crypto.createHash('sha256').update(str).digest('hex').toUpperCase();
}

/**
 * Build the form POST params for NewebPay MPG.
 * Returns { params, apiUrl, tradeNo } — same shape as ecpayService.
 * Mutates reservation.paymentRef with the MerchantOrderNo.
 * email（選填）：已記住的付款人信箱，會帶入 MPG 頁面的「付款人信箱」欄位預先填好。
 */
function createOrderParams(reservation, email, account = 1) {
  const cfg = getCfg(account);
  if (!cfg.MerchantID || !cfg.HashKey || !cfg.HashIV) {
    throw new Error(`NEWEBPAY_MERCHANT_ID${account === 2 ? '_2' : ''} / NEWEBPAY_HASH_KEY${account === 2 ? '_2' : ''} / NEWEBPAY_HASH_IV${account === 2 ? '_2' : ''} 未設定`);
  }
  if (cfg.HashKey.length !== 32 || cfg.HashIV.length !== 16) {
    throw new Error(`NEWEBPAY_HASH_KEY${account === 2 ? '_2' : ''} 須為 32 字元，NEWEBPAY_HASH_IV${account === 2 ? '_2' : ''} 須為 16 字元`);
  }

  const appUrl   = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const liffId   = process.env.LIFF_ID || '';
  const timeStamp = Math.floor(Date.now() / 1000);

  // MerchantOrderNo: max 30 alphanumeric; use unix seconds (10) + last 16 of _id (hex)
  const tradeNo = (String(timeStamp) + String(reservation._id).slice(-16))
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 30);

  const itemDesc = [reservation.venueName, reservation.planName]
    .filter(Boolean).join(' ').slice(0, 50) || '場地預約';

  const clientBackURL = `${appUrl}/newebpay/result?reservationId=${reservation._id}${liffId ? `&liffId=${liffId}` : ''}`;

  // TradeInfo is a URL-encoded query string, then AES-256-CBC encrypted
  const tradeParams = new URLSearchParams({
    MerchantID:      cfg.MerchantID,
    RespondType:     'JSON',
    TimeStamp:       String(timeStamp),
    Version:         '2.0',
    MerchantOrderNo: tradeNo,
    Amt:             String(Math.max(1, Math.round(reservation.totalPrice))),
    ItemDesc:        itemDesc,
    TradeLimit:      '900',          // 15-minute payment window
    ReturnURL:       clientBackURL,                      // user browser redirect after payment
    NotifyURL:       `${appUrl}/api/newebpay/notify`,   // async server-to-server notification
    LoginType:       '0',
    CREDIT:          '1',
    APPLEPAY:        '1',           // Apple Pay (shown only on supported devices/browsers)
    ...(email ? { Email: email.slice(0, 50) } : {})
  }).toString();

  const tradeInfo = aesEncrypt(tradeParams, cfg.HashKey, cfg.HashIV);
  const tradeSha  = genTradeSha(tradeInfo, cfg.HashKey, cfg.HashIV);

  const params = {
    MerchantID: cfg.MerchantID,
    TradeInfo:  tradeInfo,
    TradeSha:   tradeSha,
    Version:    '2.0',
  };

  return { params, apiUrl: cfg.apiUrl, tradeNo };
}

/**
 * Verify TradeSha and decrypt TradeInfo from a NewebPay notify POST body.
 * 依序試帳號 1、帳號 2（有設定才會試）的金鑰，哪一組驗章通過就是哪一組——
 * 不依賴 NewebPay 是否有在 body 裡明碼帶 MerchantID，純用簽章結果判斷，較可靠。
 * Returns { valid: false } on failure, or { valid: true, tradeData, account } on success.
 */
function verifyAndDecrypt(body) {
  const { TradeInfo, TradeSha } = body;
  if (!TradeInfo || !TradeSha) return { valid: false };

  const accounts = [1, ...(isAccountConfigured(2) ? [2] : [])];

  for (const account of accounts) {
    const cfg = getCfg(account);
    if (!cfg.HashKey || !cfg.HashIV) continue;

    const expected = genTradeSha(TradeInfo, cfg.HashKey, cfg.HashIV);
    if (expected !== TradeSha) continue;

    try {
      const raw = aesDecrypt(TradeInfo, cfg.HashKey, cfg.HashIV);
      return { valid: true, tradeData: JSON.parse(raw), account };
    } catch (e) {
      console.warn(`[NewebPay] Decrypt/parse failed (account ${account}):`, e.message);
    }
  }

  console.warn('[NewebPay] TradeSha mismatch against all configured accounts');
  return { valid: false };
}

/**
 * Build the form POST params for a HourPurchase payment via NewebPay.
 * Returns { params, apiUrl, tradeNo } — same shape as createOrderParams.
 * Mutates purchase.paymentRef with the MerchantOrderNo (caller must save).
 * email（選填）：已記住的付款人信箱，會帶入 MPG 頁面的「付款人信箱」欄位預先填好。
 */
function createHourOrderParams(purchase, email, account = 1) {
  const cfg = getCfg(account);
  if (!cfg.MerchantID || !cfg.HashKey || !cfg.HashIV) {
    throw new Error(`NEWEBPAY_MERCHANT_ID${account === 2 ? '_2' : ''} / NEWEBPAY_HASH_KEY${account === 2 ? '_2' : ''} / NEWEBPAY_HASH_IV${account === 2 ? '_2' : ''} 未設定`);
  }
  if (cfg.HashKey.length !== 32 || cfg.HashIV.length !== 16) {
    throw new Error(`NEWEBPAY_HASH_KEY${account === 2 ? '_2' : ''} 須為 32 字元，NEWEBPAY_HASH_IV${account === 2 ? '_2' : ''} 須為 16 字元`);
  }

  const appUrl    = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const liffId    = process.env.LIFF_ID || '';
  const timeStamp = Math.floor(Date.now() / 1000);

  // Prefix with 'H' to distinguish from reservation orders; max 30 chars
  const tradeNo = ('H' + String(timeStamp) + String(purchase._id).slice(-16))
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 30);

  const itemDesc = (purchase.packageName || '預購時數').slice(0, 50);
  const clientBackURL = `${appUrl}/newebpay/result?hourPurchaseId=${purchase._id}${liffId ? `&liffId=${liffId}` : ''}`;

  const tradeParams = new URLSearchParams({
    MerchantID:      cfg.MerchantID,
    RespondType:     'JSON',
    TimeStamp:       String(timeStamp),
    Version:         '2.0',
    MerchantOrderNo: tradeNo,
    Amt:             String(Math.max(1, Math.round(purchase.totalPrice))),
    ItemDesc:        itemDesc,
    TradeLimit:      '900',
    ReturnURL:       clientBackURL,
    NotifyURL:       `${appUrl}/api/newebpay/notify`,
    LoginType:       '0',
    CREDIT:          '1',
    APPLEPAY:        '1',
    ...(email ? { Email: email.slice(0, 50) } : {})
  }).toString();

  const tradeInfo = aesEncrypt(tradeParams, cfg.HashKey, cfg.HashIV);
  const tradeSha  = genTradeSha(tradeInfo, cfg.HashKey, cfg.HashIV);

  const params = {
    MerchantID: cfg.MerchantID,
    TradeInfo:  tradeInfo,
    TradeSha:   tradeSha,
    Version:    '2.0',
  };

  return { params, apiUrl: cfg.apiUrl, tradeNo };
}

module.exports = { createOrderParams, createHourOrderParams, verifyAndDecrypt, isAccountConfigured };
