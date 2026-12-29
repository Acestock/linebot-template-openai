const express = require('express');
const https = require('https');
const crypto = require('crypto');
const Venue = require('../models/Venue');
const VenuePlan = require('../models/VenuePlan');
const Reservation = require('../models/Reservation');
const Announcement = require('../models/Announcement');
const BusinessProfile = require('../models/BusinessProfile');
const BlockedSlot = require('../models/BlockedSlot');
const Task = require('../models/Task');
const TaskSubmission = require('../models/TaskSubmission');
const Coupon = require('../models/Coupon');
const DiscountCode = require('../models/DiscountCode');
const DurationPlan = require('../models/DurationPlan');
const StaffToken   = require('../models/StaffToken');
const CustomerSetting = require('../models/CustomerSetting');
const WaitlistRequest = require('../models/WaitlistRequest');
const { getAvailableSlots, checkSlotAvailability, checkAndNotifyWaitlist, dateStrFromDate } = require('../services/strategy2Service');
const { getActiveClosure } = require('../services/closureDayService');
const { createOrderParams: _ecpayCreateOrder }   = require('../services/ecpayService');
const { createOrderParams: _newebpayCreateOrder, isAccountConfigured: isNewebpayAccountConfigured } = require('../services/newebpayService');
// Switch gateway via env: PAYMENT_GATEWAY=ecpay to fall back to ECPay (default: newebpay)
// email（選填）：僅 NewebPay 支援帶入預先填好付款人信箱，ECPay 端會忽略多餘的參數
// account（選填，1或2）：對應場地綁定的收款帳號，ECPay 目前不分帳號、忽略這個參數
const createOrderParams = (reservation, email, account) =>
  (process.env.PAYMENT_GATEWAY || 'newebpay').toLowerCase() === 'ecpay'
    ? _ecpayCreateOrder(reservation)
    : _newebpayCreateOrder(reservation, email, account);
const { requestPayment: requestLinePay, isAccountConfigured: isLinepayAccountConfigured } = require('../services/linepayService');
const { pushMessage } = require('../services/lineService');
const {
  timeToMinutes,
  billedHours,
  calcShortSessionPrice,
  calcPreviewTiers,
  findCheapestCoverage,
  minutesToTimeStr
} = require('../services/shortSessionService');

const router = express.Router();

// ── 折扣碼：驗證是否可用（啟用中、在效期內、未達使用上限） ───────────────────────
async function checkDiscountCode(codeRaw) {
  const code = (codeRaw || '').trim().toUpperCase();
  if (!code) return null;
  const now = new Date();
  const dc = await DiscountCode.findOne({ code, isActive: true });
  if (!dc) return null;
  if (dc.startAt && dc.startAt > now) return null;
  if (dc.endAt && dc.endAt < now) return null;
  if (dc.maxUses > 0 && dc.usedCount >= dc.maxUses) return null;
  return dc;
}
function discountCodeValue(dc, totalPrice) {
  return dc.discountType === 'percent'
    ? totalPrice - Math.round(totalPrice * (1 - dc.discountPercent / 100))
    : Math.min(dc.discountAmount, totalPrice);
}

// ── 策略二時長方案：判斷在某個時間點是否「真的在特價中」（開啟特價 + 特價>0 + 未過期） ──
function isPlanOnSaleAt(plan, instant) {
  return !!(plan.onSale && plan.salePrice > 0 && (!plan.saleEndAt || new Date(plan.saleEndAt) > instant));
}
// 用「現在」判斷——沒有指定日期時的預設行為（例如場地總覽頁的特價標示預覽）
function isPlanOnSaleNow(plan) {
  return isPlanOnSaleAt(plan, new Date());
}
// 用「預約日期」判斷——避免特價狀態只看瀏覽當下的真實時間、而跟實際要預約的日期脫鉤
// （例如特價設定到 11/14 00:00 結束，用戶挑 11/14 當天時方案清單就該顯示原價，
// 不是要等「現在」這個瞬間真的過了 11/14 00:00 才會變回原價）
function isPlanOnSaleForDate(plan, dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dayStartUTC = new Date(Date.UTC(y, m - 1, d) - 8 * 60 * 60 * 1000);
  return isPlanOnSaleAt(plan, dayStartUTC);
}

// ── 台北時間（UTC+8）的「今天」日期字串 ─────────────────────────────────────────
// 伺服器（Railway）是以 UTC 計時，若直接用 `new Date(); setHours(0,0,0,0)` 取得的
// 「今天」其實是 UTC 的今天。台北時間 00:00–08:00 這段 UTC 還沒跨過午夜，會少算
// 一天，導致 8 天預約視窗/場地列表在這段時間少了最後一天（顯示已額滿、無法預約）。
function taipeiTodayStr() {
  const taipei = new Date(Date.now() + 8 * 60 * 60 * 1000);
  return taipei.toISOString().slice(0, 10);
}
function taipeiTodayUTCMidnightMs() {
  const [y, m, d] = taipeiTodayStr().split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

// ── 預約開放範圍：最多可預約到「今天起 8 天內」（與場地列表的日期分頁範圍一致） ───
function maxBookingDateStr() {
  const max = new Date(taipeiTodayUTCMidnightMs() + 7 * 24 * 60 * 60 * 1000);
  return max.toISOString().slice(0, 10);
}
function isBeyondBookingWindow(dateStr) {
  return dateStr > maxBookingDateStr();
}

// ── LIFF Session store (in-memory, 30min TTL) ─────────────────────────────────
const liffSessions = new Map(); // token → { lineUserId, displayName, pictureUrl, expiresAt }

function createLiffToken(userId, displayName, pictureUrl) {
  const token = crypto.randomBytes(24).toString('hex');
  liffSessions.set(token, {
    lineUserId: userId,
    displayName,
    pictureUrl,
    expiresAt: Date.now() + 30 * 60 * 1000
  });
  return token;
}

function liffAuth(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.query.token;
  if (!token) return res.status(401).json({ error: 'LIFF token required' });
  const session = liffSessions.get(token);
  if (!session) return res.status(401).json({ error: 'Invalid LIFF token' });
  if (Date.now() > session.expiresAt) {
    liffSessions.delete(token);
    return res.status(401).json({ error: 'LIFF token expired' });
  }
  req.liffUser = session;
  next();
}

// 非強制版本：有合法 token 就回傳對應 session，沒有或過期就回傳 null（不擋請求）
// 用於「順便」帶出使用者資訊的公開查詢（例如查詢時段是否已候補過）
function softLiffUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : req.query.token;
  if (!token) return null;
  const session = liffSessions.get(token);
  if (!session || Date.now() > session.expiresAt) return null;
  return session;
}

// Verify LINE access token with LINE API
function verifyLineToken(accessToken) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.line.me',
      path: '/oauth2/v2.1/verify?access_token=' + encodeURIComponent(accessToken),
      method: 'GET'
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode === 200) resolve(parsed);
          else reject(new Error(parsed.error_description || 'Token verify failed'));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// Get LINE user profile from access token
function getLineProfile(accessToken) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: 'api.line.me',
      path: '/v2/profile',
      method: 'GET',
      headers: { Authorization: 'Bearer ' + accessToken }
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode === 200) resolve(parsed);
          else reject(new Error('Get profile failed'));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

// ── Helper: get slot availability for a venue on a date ───────────────────────
async function getSlotAvailability(venueId, maxCapacity, dateStr) {
  const date = new Date(dateStr);
  const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dateEnd   = new Date(dateStart.getTime() + 24 * 60 * 60 * 1000);
  const slotKeys = ['morning', 'afternoon', 'evening'];
  const result = {};

  // 公休（全站或該場地專屬）：三個時段一律回傳已封鎖 + 原因，略過後續查詢
  const closure = await getActiveClosure(dateStr, venueId);
  if (closure) {
    for (const slot of slotKeys) {
      result[slot] = { remaining: 0, total: maxCapacity, blocked: true, closureReason: closure.reason };
    }
    return result;
  }

  // Check for active blocked slots on this date
  const blocks = await BlockedSlot.find({
    venueId, isActive: true,
    date: { $gte: dateStart, $lt: dateEnd }
  }).lean();

  for (const slot of slotKeys) {
    const block = blocks.find(b => b.slots.includes(slot));
    const count = await Reservation.countDocuments({
      venueId, date: { $gte: dateStart, $lt: dateEnd },
      slots: slot,
      status: { $in: ['confirmed', 'checked_in'] }
    });
    if (block) {
      const reserved = block.capacity > 0 ? block.capacity : maxCapacity;
      const remaining = Math.max(0, maxCapacity - count - reserved);
      result[slot] = {
        remaining, total: maxCapacity,
        blocked: remaining === 0,
        eventName: block.eventName,
        reservedCapacity: reserved
      };
      continue;
    }
    result[slot] = { remaining: Math.max(0, maxCapacity - count), total: maxCapacity };
  }
  return result;
}

// ── Helper: 策略二場地列表用的粗略可用性（早上/下午/晚上），以「最短時長方案」判斷 ──
// 策略二預約不會寫入 slots 欄位，不能沿用 getSlotAvailability 的查詢方式，
// 否則列表會永遠顯示有位（見場地列表全額滿卻顯示綠色的 bug）。
const S2_BUCKET_HOURS = { morning: [8, 12], afternoon: [12, 18], evening: [18, 24] };

async function getStrategy2SlotAvailability(venue, dateStr) {
  const maxCapacity = venue.maxCapacityPerSlot;
  const openHour  = venue.s2OpenHour  ?? 7;
  const closeHour = venue.s2CloseHour ?? 22;
  const slotKeys = ['morning', 'afternoon', 'evening'];
  const result = {};

  // 公休（全站或該場地專屬）：沿用既有判斷
  const closure = await getActiveClosure(dateStr, venue._id);
  if (closure) {
    for (const slot of slotKeys) result[slot] = { remaining: 0, total: maxCapacity, blocked: true, closureReason: closure.reason };
    return result;
  }

  const plans = await DurationPlan.find({ venueId: venue._id, isActive: true }).lean();
  const positiveDurations = plans.filter(p => p.durationMinutes > 0).map(p => p.durationMinutes);
  const shortestMinutes = positiveDurations.length
    ? Math.min(...positiveDurations)
    : Math.max(30, (closeHour - openHour) * 60); // 只有「整天」方案時，以整天長度當最短單位

  const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
  const [y, m, d] = dateStr.split('-').map(Number);
  const midnightUTC = Date.UTC(y, m - 1, d) - TZ_OFFSET_MS;
  const openUTC  = midnightUTC + openHour  * 60 * 60 * 1000;
  const closeUTC = midnightUTC + closeHour * 60 * 60 * 1000;

  if (openUTC >= closeUTC) {
    for (const slot of slotKeys) result[slot] = { remaining: 0, total: maxCapacity };
    return result;
  }

  // 一次查出當天所有策略二預約，後續在 JS 裡計算每 30 分鐘區塊的剩餘量
  const dayReservations = await Reservation.find({
    venueId: venue._id, strategy: 2,
    status: { $in: ['confirmed', 'checked_in'] },
    startTime: { $lt: new Date(closeUTC) },
    endTime:   { $gt: new Date(openUTC) }
  }).select('startTime endTime').lean();

  const blockMs = 30 * 60 * 1000;
  const blockStarts = [];
  for (let t = openUTC; t < closeUTC; t += blockMs) blockStarts.push(t);
  const blockRemaining = blockStarts.map(bs => {
    const be = bs + blockMs;
    const count = dayReservations.filter(r => r.startTime.getTime() < be && r.endTime.getTime() > bs).length;
    return Math.max(0, maxCapacity - count);
  });

  const blocksNeeded = Math.max(1, Math.ceil(shortestMinutes / 30));
  const now = Date.now();

  for (const slot of slotKeys) {
    const [bh0, bh1] = S2_BUCKET_HOURS[slot];
    const bucketStartUTC = Math.max(openUTC, midnightUTC + bh0 * 60 * 60 * 1000);
    const bucketEndUTC   = Math.min(closeUTC, midnightUTC + bh1 * 60 * 60 * 1000);

    let maxRemaining = 0;
    for (let i = 0; i < blockStarts.length; i++) {
      const bs = blockStarts[i];
      if (bs < bucketStartUTC || bs >= bucketEndUTC) continue;
      if (bs < now) continue; // 已過去的起始時間不算可預約
      const windowEnd = bs + blocksNeeded * blockMs;
      if (windowEnd > closeUTC) continue; // 最短時長從這裡開始會超過閉館時間
      let windowMin = maxCapacity;
      for (let k = 0; k < blocksNeeded; k++) windowMin = Math.min(windowMin, blockRemaining[i + k] ?? 0);
      if (windowMin > maxRemaining) maxRemaining = windowMin;
    }
    result[slot] = { remaining: maxRemaining, total: maxCapacity };
  }
  return result;
}

// ── GET /api/liff/config ───────────────────────────────────────────────────────
// 公開端點：LIFF 初始化時取得系統設定（不需 auth）
router.get('/config', async (req, res) => {
  try {
    const profile = await BusinessProfile.findOne().lean();
    res.json({
      liffTitle:      profile?.liffTitle      || '預約入場系統',
      brandColor:     profile?.brandColor     || '#C9A882',
      brandTextColor: profile?.brandTextColor || '#3E2723',
    });
  } catch (err) {
    res.json({ liffTitle: '預約入場系統', brandColor: '#C9A882', brandTextColor: '#3E2723' });
  }
});

// ── POST /api/liff/auth ────────────────────────────────────────────────────────
router.post('/auth', async (req, res) => {
  try {
    const { accessToken } = req.body;
    if (!accessToken) return res.status(400).json({ error: 'accessToken required' });
    // Verify token with LINE
    await verifyLineToken(accessToken);
    // Get profile
    const profile = await getLineProfile(accessToken);
    const sessionToken = createLiffToken(profile.userId, profile.displayName, profile.pictureUrl);
    res.json({
      sessionToken,
      userId: profile.userId,
      displayName: profile.displayName,
      pictureUrl: profile.pictureUrl
    });
  } catch (err) {
    res.status(401).json({ error: err.message || 'Auth failed' });
  }
});

// ── GET /api/liff/profile ──────────────────────────────────────────────────────
// 目前只有 email（付款信箱，記住後自動帶入藍新金流付款頁的信箱欄位）
router.get('/profile', liffAuth, async (req, res) => {
  try {
    const cs = await CustomerSetting.findOne({ lineUserId: req.liffUser.lineUserId }).lean();
    res.json({ email: cs?.email || '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PATCH /api/liff/profile ────────────────────────────────────────────────────
router.patch('/profile', liffAuth, async (req, res) => {
  try {
    const { email } = req.body;
    const trimmed = (email || '').trim();
    if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      return res.status(400).json({ error: 'Email 格式不正確' });
    }
    await CustomerSetting.findOneAndUpdate(
      { lineUserId: req.liffUser.lineUserId },
      { email: trimmed },
      { upsert: true }
    );
    res.json({ email: trimmed });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/venues ───────────────────────────────────────────────────────
// Returns active venues with 5-day slot availability (today + next 4 days)
router.get('/venues', async (req, res) => {
  try {
    const venues = await Venue.find({ isActive: true }).sort({ order: 1, createdAt: 1 }).lean();
    const todayUTCMidnightMs = taipeiTodayUTCMidnightMs();
    const days = Array.from({ length: 8 }, (_, i) =>
      new Date(todayUTCMidnightMs + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    );

    const result = await Promise.all(venues.map(async (v) => {
      const availByDay = await Promise.all(
        days.map(d => v.strategy === 2
          ? getStrategy2SlotAvailability(v, d)
          : getSlotAvailability(v._id, v.maxCapacityPerSlot, d))
      );
      const availability = Object.fromEntries(days.map((d, i) => [d, availByDay[i]]));
      return { ...v, availability };
    }));
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/venues/:id ───────────────────────────────────────────────────
router.get('/venues/:id', async (req, res) => {
  try {
    const venue = await Venue.findById(req.params.id).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: 'Venue not found' });

    // 平台維護模式：非白名單使用者只回傳場地名稱，前端顯示維護畫面
    const lineUserId = req.query.lineUserId || '';
    if (venue.maintenanceMode && !(venue.maintenanceBypassUserIds || []).includes(lineUserId)) {
      return res.json({ _id: venue._id, name: venue.name, maintenanceMode: true });
    }

    const plans = await VenuePlan.find({ venueId: req.params.id, isActive: true }).sort({ order: 1 }).lean();
    const now = new Date();
    const announcements = await Announcement.find({
      isActive: true,
      $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }]
    }).sort({ createdAt: -1 }).lean();
    res.json({ ...venue, plans, announcements });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/venues/:id/availability?date=YYYY-MM-DD ─────────────────────
router.get('/venues/:id/availability', async (req, res) => {
  try {
    const venue = await Venue.findById(req.params.id).lean();
    if (!venue) return res.status(404).json({ error: 'Venue not found' });
    const dateStr = req.query.date || new Date().toISOString().slice(0, 10);
    const avail = await getSlotAvailability(venue._id, venue.maxCapacityPerSlot, dateStr);
    res.json({ date: dateStr, slots: avail });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/venues/:id/short-session-quote ──────────────────────────────
router.get('/venues/:id/short-session-quote', async (req, res) => {
  try {
    const venue = await Venue.findById(req.params.id).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: 'Venue not found' });
    if (!venue.shortSession?.enabled) return res.status(404).json({ error: '此場地未開放計時入場' });

    const config = venue.shortSession;
    const now = new Date();

    // All time calculations use Taiwan time (UTC+8)
    const taipei = new Date(now.getTime() + 8 * 60 * 60 * 1000);
    const dateStr = taipei.toISOString().slice(0, 10);
    const h = taipei.getUTCHours();
    const currentSlot = h >= 7 && h < 12 ? 'morning' : h >= 12 && h < 18 ? 'afternoon' : 'evening';

    const [avail, allPlans] = await Promise.all([
      getSlotAvailability(venue._id, venue.maxCapacityPerSlot, dateStr),
      VenuePlan.find({ venueId: venue._id, isActive: true }).lean()
    ]);

    const slotAvail = avail[currentSlot] || { remaining: 0 };
    const available = !slotAvail.blocked && slotAvail.remaining > (config.maxCapacityBlock || 2);

    const singlePlans = allPlans.filter(p => p.type === 'single');
    const checkInMinute = timeToMinutes(now);

    const tiers = calcPreviewTiers(singlePlans, checkInMinute, config);

    // Find cheapest over-3hr coverage: simulate entering just past the 190-min grace window
    const overResult = findCheapestCoverage(allPlans, checkInMinute, checkInMinute + 200, config);

    res.json({
      available,
      remaining: slotAvail.remaining,
      closureReason: slotAvail.closureReason || null,
      currentSlot,
      checkInMinute,
      tiers: tiers.map(t => ({
        hours: t.hours,
        price: t.price,
        exitMinute: t.exitMinute,
        exitTimeStr: minutesToTimeStr(t.exitMinute)
      })),
      overThreeHours: overResult.minCost !== null ? {
        minPrice: overResult.minCost,
        validUntil: overResult.validUntil,
        validUntilStr: minutesToTimeStr(overResult.validUntil)
      } : null
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/venues/:id/strategy2-slots ──────────────────────────────────
// ?date=YYYY-MM-DD&durationMinutes=180
router.get('/venues/:id/strategy2-slots', async (req, res) => {
  try {
    const venue = await Venue.findById(req.params.id).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: '場地不存在' });
    if (venue.strategy !== 2) return res.status(400).json({ error: '此場地非策略二' });

    const { date, durationMinutes } = req.query;
    if (!date) return res.status(400).json({ error: 'date 為必填' });
    // durationMinutes=0 means all-day; must handle 0 explicitly (falsy)
    const dur = durationMinutes !== undefined ? parseInt(durationMinutes, 10) : 90;

    const closure = await getActiveClosure(date, venue._id);
    if (closure) return res.json({ slots: [], closed: true, reason: closure.reason });

    const slots = await getAvailableSlots(
      venue._id, date,
      venue.s2OpenHour  ?? 7,
      venue.s2CloseHour ?? 22,
      dur,
      venue.maxCapacityPerSlot
    );

    // 若帶有效 token，順便標出「已滿」時段中哪些該用戶已登記過空位候補（pending），
    // 讓前端把對應按鈕顯示成「已登記」。
    const softUser = softLiffUser(req);
    if (softUser) {
      const starts = slots.filter(s => !s.available && !s.past).map(s => new Date(s.startTime));
      if (starts.length) {
        const mine = await WaitlistRequest.find({
          lineUserId: softUser.lineUserId, venueId: venue._id, status: 'pending',
          startTime: { $in: starts }
        }).lean();
        const waitlistedKeys = new Set(mine.map(w => w.startTime.toISOString()));
        slots.forEach(s => { s.waitlisted = waitlistedKeys.has(s.startTime); });
      }
    }

    res.json({ slots });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /api/liff/venues/:id/strategy2-waitlist ───────────────────────────────
// 針對策略二已滿時段登記「空位提醒」候補；純通知機制，不會幫用戶佔位。
router.post('/venues/:id/strategy2-waitlist', liffAuth, async (req, res) => {
  try {
    const venue = await Venue.findById(req.params.id).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: '場地不存在' });
    if (venue.strategy !== 2) return res.status(400).json({ error: '此場地非策略二' });

    const { startTime, endTime, durationPlanId } = req.body;
    if (!startTime || !endTime) return res.status(400).json({ error: 'startTime, endTime 為必填' });

    const sTime = new Date(startTime);
    const eTime = new Date(endTime);
    if (isNaN(sTime) || isNaN(eTime) || eTime <= sTime)
      return res.status(400).json({ error: '時段資料有誤' });
    if (sTime <= new Date())
      return res.status(400).json({ error: '此時段已過，無法登記候補' });

    let dPlan = null;
    if (durationPlanId) dPlan = await DurationPlan.findById(durationPlanId).lean();

    // 伺服器端再次確認此時段目前確實已滿，避免無意義的候補紀錄
    const avail = await checkSlotAvailability(venue._id, sTime, eTime, venue.maxCapacityPerSlot);
    if (avail.available)
      return res.status(409).json({ error: '此時段目前尚有空位，請直接預約' });

    const { lineUserId, displayName, pictureUrl } = req.liffUser;

    const existing = await WaitlistRequest.findOne({
      lineUserId, venueId: venue._id, status: 'pending', startTime: sTime, endTime: eTime
    });
    if (existing) return res.json({ ok: true, alreadyRequested: true, waitlist: existing });

    const waitlist = await WaitlistRequest.create({
      lineUserId, displayName, pictureUrl,
      venueId: venue._id, venueName: venue.name,
      date: sTime, startTime: sTime, endTime: eTime,
      durationPlanId: dPlan?._id || null,
      durationPlanName: dPlan?.name || '',
      durationMinutes: dPlan?.durationMinutes ?? 0,
      status: 'pending'
    });
    res.json({ ok: true, waitlist });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── DELETE /api/liff/venues/:id/strategy2-waitlist ─────────────────────────────
// 取消先前登記的「空位提醒」候補（用戶再點一次按鈕＝取消提醒）
router.delete('/venues/:id/strategy2-waitlist', liffAuth, async (req, res) => {
  try {
    const { startTime, endTime } = req.body;
    if (!startTime || !endTime) return res.status(400).json({ error: 'startTime, endTime 為必填' });

    const sTime = new Date(startTime);
    const eTime = new Date(endTime);
    if (isNaN(sTime) || isNaN(eTime)) return res.status(400).json({ error: '時段資料有誤' });

    const waitlist = await WaitlistRequest.findOne({
      lineUserId: req.liffUser.lineUserId, venueId: req.params.id,
      status: 'pending', startTime: sTime, endTime: eTime
    });
    if (!waitlist) return res.status(404).json({ error: '找不到候補紀錄' });

    waitlist.status = 'cancelled';
    await waitlist.save();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/liff/venues/:id/duration-plans ───────────────────────────────────
// ?date=YYYY-MM-DD（可選）：有帶就依「預約日期」判斷特價是否仍有效，
// 沒帶則退回用「現在」判斷（例如場地總覽頁，還沒挑日期）
router.get('/venues/:id/duration-plans', async (req, res) => {
  try {
    const plans = await DurationPlan.find({ venueId: req.params.id, isActive: true })
      .sort({ order: 1, createdAt: 1 }).lean();
    // onSale 回傳「目前是否真的在特價中」的即時結果，而非後台原始設定值，
    // 這樣特價結束時間一到，使用者端顯示會自動變回原價，不用手動去後台關掉開關
    const { date } = req.query;
    const result = plans.map(p => ({ ...p, onSale: date ? isPlanOnSaleForDate(p, date) : isPlanOnSaleNow(p) }));
    res.json(result);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── GET /api/liff/venues/:id/today-events ─────────────────────────────────────
// Returns today's BlockedSlots that have a buttonName (for event entry button)
// Does NOT expose accessPassword
router.get('/venues/:id/today-events', async (req, res) => {
  try {
    const venue = await Venue.findById(req.params.id).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: 'Venue not found' });

    // Today in Asia/Taipei (UTC+8)
    const nowTW = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const dateStr = nowTW.toISOString().slice(0, 10);
    const dateStart = new Date(dateStr + 'T00:00:00+08:00');
    const dateEnd   = new Date(dateStr + 'T23:59:59+08:00');

    const blocks = await BlockedSlot.find({
      venueId: req.params.id, isActive: true,
      buttonName: { $ne: '' },
      date: { $gte: dateStart, $lte: dateEnd }
    }).lean();

    res.json(blocks.map(b => ({
      _id:       b._id,
      eventName: b.eventName,
      buttonName: b.buttonName,
      slots:     b.slots
    })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /api/liff/venues/:id/event-entry ─────────────────────────────────────
// Verify event password and return a 5-minute QR token
router.post('/venues/:id/event-entry', async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: '請輸入密碼' });

    const venue = await Venue.findById(req.params.id).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: 'Venue not found' });

    const nowTW = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const dateStr = nowTW.toISOString().slice(0, 10);
    const dateStart = new Date(dateStr + 'T00:00:00+08:00');
    const dateEnd   = new Date(dateStr + 'T23:59:59+08:00');

    const block = await BlockedSlot.findOne({
      venueId: req.params.id, isActive: true,
      accessPassword: password,
      date: { $gte: dateStart, $lte: dateEnd }
    }).lean();

    if (!block) return res.status(401).json({ error: '密碼不正確' });

    const token = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await StaffToken.create({
      token, venueId: venue._id, venueName: venue.name,
      label: block.eventName || block.buttonName || '活動入場',
      expiresAt
    });

    res.json({ qrToken: token, expiresAt, eventName: block.eventName || block.buttonName });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── POST /api/liff/reservations ───────────────────────────────────────────────
router.post('/reservations', liffAuth, async (req, res) => {
  try {
    const {
      venueId, planId, date, slots, expectedCheckIn, expectedCheckOut, note, mode,
      // Strategy 2 fields
      durationPlanId, startTime, endTime, durationMinutes: durMins
    } = req.body;

    const venue = await Venue.findById(venueId).lean();
    if (!venue || !venue.isActive) return res.status(404).json({ error: 'Venue not found' });

    const lineUserId = req.liffUser.lineUserId;

    // 平台維護模式（伺服器端強制檢查，非僅前端阻擋）
    if (venue.maintenanceMode && !(venue.maintenanceBypassUserIds || []).includes(lineUserId))
      return res.status(409).json({ error: '平台維護中，暫停預約，請稍後再試' });

    // ── 未付款鎖定 ──────────────────────────────────────────────────────────
    // 同時檢查 paymentStatus：unpaidExit 曾有付款管道忘了清除的 bug（已修），
    // 這裡額外比對 paymentStatus，就算哪個管道又漏清，已付款的紀錄也不會誤擋新預約
    const hasUnpaidExit = await Reservation.findOne({ lineUserId, unpaidExit: true, paymentStatus: { $ne: 'paid' } });
    if (hasUnpaidExit)
      return res.status(403).json({ error: '您有未完成付款的記錄，暫時無法預約。請先至預約紀錄完成補付款，或聯絡工作人員處理。' });

    // ── 預約未到鎖定 ────────────────────────────────────────────────────────
    // 累計未到達門檻（見 noShowService.js）會鎖住預約功能，須私訊客服人工後台解鎖
    const customerSetting = await CustomerSetting.findOne({ lineUserId }).lean();
    if (customerSetting?.bookingLocked)
      return res.status(403).json({ error: '您的預約功能已因多次預約未到暫時鎖定，請私訊我們的 LINE 官方帳號聯繫工作人員解鎖。' });

    // ══════════════════════════════════════════════════════════════════════════
    // 策略二：自由時段制（固定起始 + 固定時長）
    // ══════════════════════════════════════════════════════════════════════════
    if (venue.strategy === 2) {
      if (!startTime || !endTime || !durationPlanId)
        return res.status(400).json({ error: 'strategy 2: startTime, endTime, durationPlanId required' });

      const dPlan = await DurationPlan.findById(durationPlanId).lean();
      if (!dPlan || !dPlan.isActive) return res.status(404).json({ error: '方案不存在' });

      const sTime = new Date(startTime);
      const eTime = new Date(endTime);

      // 預約開放範圍（伺服器端強制檢查，非僅前端阻擋）
      if (isBeyondBookingWindow(sTime.toISOString().slice(0, 10)))
        return res.status(409).json({ error: '僅開放 8 天內的預約' });

      // 公休（全站或該場地專屬，伺服器端強制檢查，非僅前端阻擋）
      const closureS2 = await getActiveClosure(sTime.toISOString().slice(0, 10), venueId);
      if (closureS2) return res.status(409).json({ error: `公休：${closureS2.reason}` });

      // 營業時間範圍（伺服器端強制檢查，非僅前端阻擋）：
      // 入場不得早於開館；離場不得晚於閉館——臨時入場寬限區間的離場時間
      // 已由前端截斷為閉館時間，這裡只是防止用戶端送出超過閉館的 endTime。
      {
        const openHourS2  = venue.s2OpenHour  ?? 7;
        const closeHourS2 = venue.s2CloseHour ?? 22;
        const taipeiDateStr = new Date(sTime.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const [dy, dm, dd] = taipeiDateStr.split('-').map(Number);
        const midnightUTC = Date.UTC(dy, dm - 1, dd) - 8 * 60 * 60 * 1000;
        const openUTC  = midnightUTC + openHourS2  * 60 * 60 * 1000;
        const closeUTC = midnightUTC + closeHourS2 * 60 * 60 * 1000;
        if (sTime.getTime() < openUTC || eTime.getTime() > closeUTC || eTime.getTime() <= sTime.getTime())
          return res.status(409).json({ error: '預約時間超出營業時間' });
      }

      // 重複預約防呆：同用戶同場地時間重疊
      const dupS2 = await Reservation.findOne({
        lineUserId, venueId, strategy: 2,
        status: { $in: ['confirmed', 'checked_in'] },
        startTime: { $lt: eTime },
        endTime:   { $gt: sTime }
      });
      if (dupS2) return res.status(409).json({ error: '您在此時段已有預約，請勿重複預約' });

      // 容量檢查：刻意放在最後、緊接著寫入預約之前，縮小「查詢」跟「寫入」中間的空窗，
      // 降低兩人同時搶最後名額時都通過檢查、導致超收的機率（非 100% 杜絕，但改動單純）
      const avail = await checkSlotAvailability(venueId, sTime, eTime, venue.maxCapacityPerSlot);
      if (!avail.available)
        return res.status(409).json({ error: '此時段座位已滿，請選擇其他時間' });

      // 入場時間範圍：提前 15 分鐘到延後 30 分鐘
      const checkIn15Min = new Date(sTime.getTime() - 15 * 60 * 1000);

      const reservation = await Reservation.create({
        lineUserId,
        displayName:      req.liffUser.displayName,
        pictureUrl:       req.liffUser.pictureUrl,
        venueId,
        venueName:        venue.name,
        date:             sTime,
        durationPlanId:   dPlan._id,
        durationPlanName: dPlan.name,
        durationMinutes:  dPlan.durationMinutes,
        slots:            [],
        // 用實際入場時間判斷是否仍在特價期間，而非「送出預約當下」的真實時間——
        // 避免卡在特價截止前一刻搶單到過期後才用的時段、或反過來誤收原價
        totalPrice:       isPlanOnSaleAt(dPlan, sTime) ? dPlan.salePrice : dPlan.price,
        startTime:        sTime,
        endTime:          eTime,
        expectedCheckIn:  checkIn15Min,
        expectedCheckOut: eTime,
        strategy:         2,
        note:             note || '',
        mode:             'normal',
        status:           'confirmed',
        paymentStatus:    dPlan.price > 0 ? 'unpaid' : 'free',
        qrToken:          crypto.randomUUID()
      });
      return res.json(reservation);
    }

    // ══════════════════════════════════════════════════════════════════════════
    // 策略一：原有時段制
    // ══════════════════════════════════════════════════════════════════════════
    if (!date || !slots || !slots.length)
      return res.status(400).json({ error: 'venueId, date, slots required' });

    const dateStr = typeof date === 'string' ? date : new Date(date).toISOString().slice(0, 10);

    // 預約開放範圍（伺服器端強制檢查，非僅前端阻擋）
    if (isBeyondBookingWindow(dateStr))
      return res.status(409).json({ error: '僅開放 8 天內的預約' });

    // 公休（全站或該場地專屬，伺服器端強制檢查，非僅前端阻擋）
    const closureS1 = await getActiveClosure(dateStr, venueId);
    if (closureS1) return res.status(409).json({ error: `公休：${closureS1.reason}` });

    const avail   = await getSlotAvailability(venueId, venue.maxCapacityPerSlot, dateStr);

    const isShortSession = mode === 'walkin_short';
    if (isShortSession) {
      if (!venue.shortSession?.enabled)
        return res.status(400).json({ error: '此場地未開放計時入場' });
      const cfg = venue.shortSession;
      const currentSlot = slots[0];
      const slotAvail = avail[currentSlot] || {};
      if (slotAvail.blocked)
        return res.status(409).json({ error: '此時段已包場，無法計時入場' });
      if ((slotAvail.remaining ?? 0) <= (cfg.maxCapacityBlock || 2))
        return res.status(409).json({ error: '目前人數已達上限，暫停計時入場' });
    } else {
      for (const slot of slots) {
        if (avail[slot] && avail[slot].remaining <= 0)
          return res.status(409).json({ error: `${slot} 時段已額滿` });
      }
    }

    const dateStart = new Date(dateStr + 'T00:00:00+08:00');
    const dateEnd   = new Date(dateStr + 'T23:59:59+08:00');
    const dup = await Reservation.findOne({
      lineUserId,
      venueId,
      date: { $gte: dateStart, $lte: dateEnd },
      slots: { $in: slots },
      status: { $in: ['confirmed', 'checked_in'] }
    });
    if (dup) return res.status(409).json({ error: '您已預約此場地的相同時段，請勿重複預約' });

    let planName = '', totalPrice = 0, initialStatus = 'confirmed';
    let checkInTime  = expectedCheckIn  ? new Date(expectedCheckIn)  : undefined;
    let checkOutTime = expectedCheckOut ? new Date(expectedCheckOut) : undefined;

    if (isShortSession) {
      initialStatus = 'checked_in';
      checkInTime   = new Date();
      checkOutTime  = undefined;
      planName      = '計時入場';
    } else if (planId) {
      const plan = await VenuePlan.findById(planId).lean();
      if (plan) { planName = plan.name; totalPrice = (plan.onSale && plan.salePrice > 0) ? plan.salePrice : plan.price; }
    }

    const reservation = await Reservation.create({
      lineUserId,
      displayName:     req.liffUser.displayName,
      pictureUrl:      req.liffUser.pictureUrl,
      venueId,
      venueName:       venue.name,
      date:            new Date(date),
      planId:          planId || undefined,
      planName,
      slots,
      totalPrice,
      expectedCheckIn:  checkInTime,
      expectedCheckOut: checkOutTime,
      note:            note || '',
      mode:            isShortSession ? 'walkin_short' : 'normal',
      strategy:        1,
      status:          initialStatus,
      paymentStatus:   totalPrice > 0 ? 'unpaid' : (isShortSession ? 'unpaid' : 'free'),
      qrToken:         crypto.randomUUID()
    });
    res.json(reservation);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/reservations ────────────────────────────────────────────────
router.get('/reservations', liffAuth, async (req, res) => {
  try {
    const reservations = await Reservation.find({ lineUserId: req.liffUser.lineUserId })
      .sort({ date: -1, createdAt: -1 }).lean();
    res.json(reservations);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/liff/reservations/:id ────────────────────────────────────────
router.delete('/reservations/:id', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.lineUserId !== req.liffUser.lineUserId)
      return res.status(403).json({ error: 'Forbidden' });
    if (r.status === 'checked_in' || r.status === 'completed')
      return res.status(400).json({ error: '已入場或已完成的預約無法取消' });
    r.status = 'cancelled';
    await r.save();

    // 策略二：釋出容量，檢查是否有候補可通知
    if (r.strategy === 2 && r.startTime) {
      checkAndNotifyWaitlist(r.venueId, dateStrFromDate(r.startTime)).catch(() => {});
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/reservations/:id/short-session-price ───────────────────────
// Returns the estimated price for an active short-session walk-in based on current time
router.get('/reservations/:id/short-session-price', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id).lean();
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.lineUserId !== req.liffUser.lineUserId)
      return res.status(403).json({ error: 'Forbidden' });
    if (r.mode !== 'walkin_short')
      return res.status(400).json({ error: '此預約不是計時入場' });
    if (!r.expectedCheckIn)
      return res.status(400).json({ error: '尚未記錄入場時間' });

    const venue = await Venue.findById(r.venueId).lean();
    if (!venue) return res.status(404).json({ error: 'Venue not found' });
    const config = venue.shortSession || {};

    const allPlans = await VenuePlan.find({ venueId: r.venueId, isActive: true }).lean();
    const singlePlans = allPlans.filter(p => p.type === 'single');

    const now = new Date();
    const checkInMinute = timeToMinutes(new Date(r.expectedCheckIn));
    const nowMinute = timeToMinutes(now);
    const actualMinutes = Math.max(1, nowMinute - checkInMinute);
    const isOver = actualMinutes > 190;

    let price, bh;
    if (isOver) {
      const result = findCheapestCoverage(allPlans, checkInMinute, nowMinute, config);
      price = result.minCost || 0;
      bh = null;
    } else {
      const result = calcShortSessionPrice(singlePlans, checkInMinute, actualMinutes, config);
      price = result.price;
      bh = result.billedHours;
    }

    res.json({ actualMinutes, billedHours: bh, price, isOverThreeHours: isOver });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/liff/reservations/:id/discount-code/validate ────────────────────
// 試算折扣碼可折抵金額，不消耗使用次數（真正扣用量在付款成功的 webhook）
router.post('/reservations/:id/discount-code/validate', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id).lean();
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.lineUserId !== req.liffUser.lineUserId)
      return res.status(403).json({ error: 'Forbidden' });

    const dc = await checkDiscountCode(req.body.code);
    if (!dc) return res.status(404).json({ error: '折扣碼無效、已過期或已達使用上限' });

    const discount = discountCodeValue(dc, r.totalPrice);
    res.json({ valid: true, code: dc.code, discountAmount: discount, effectivePrice: Math.max(0, r.totalPrice - discount) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/liff/reservations/:id/payment ───────────────────────────────────
// Initiate payment (NewebPay by default; set PAYMENT_GATEWAY=ecpay to use ECPay)
// Returns { form: { action, fields } } for the client to POST via hidden form
// Accepts optional body.couponId to apply a discount coupon
router.post('/reservations/:id/payment', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.lineUserId !== req.liffUser.lineUserId)
      return res.status(403).json({ error: 'Forbidden' });
    if (r.status !== 'checked_in' && !(r.status === 'completed' && r.unpaidExit))
      return res.status(400).json({ error: '此預約狀態無法付款' });
    if (r.paymentStatus === 'paid')
      return res.status(400).json({ error: '此預約已完成付款' });

    // Short-session: always recalculate price at payment time (covers multi-attempt retries)
    if (r.mode === 'walkin_short') {
      const venue = await Venue.findById(r.venueId).lean();
      const config = (venue && venue.shortSession) || {};
      const allPlans = await VenuePlan.find({ venueId: r.venueId, isActive: true }).lean();
      const singlePlans = allPlans.filter(p => p.type === 'single');
      const checkInMinute = timeToMinutes(new Date(r.expectedCheckIn));
      const nowMinute = timeToMinutes(new Date());
      const actualMinutes = Math.max(1, nowMinute - checkInMinute);
      let price;
      if (actualMinutes > 190) {
        const result = findCheapestCoverage(allPlans, checkInMinute, nowMinute, config);
        price = result.minCost || config.minHourPrice || 40;
      } else {
        price = calcShortSessionPrice(singlePlans, checkInMinute, actualMinutes, config).price;
      }
      r.totalPrice = price;
      r.paymentStatus = 'unpaid';
      await r.save();
    }

    // Free reservation — skip payment, auto checkout
    if (r.totalPrice <= 0) {
      r.paymentStatus = 'free';
      r.status = 'completed';
      await r.save();
      return res.json({ skip: true });
    }

    // Apply coupon or discount code if provided（互斥，coupon 優先）
    const { couponId, discountCode } = req.body;
    let effectivePrice = r.totalPrice;
    let coupon = null;
    let discountApplied = false;
    if (couponId) {
      coupon = await Coupon.findOne({ _id: couponId, lineUserId: req.liffUser.lineUserId, status: 'valid' });
      if (coupon && coupon.expiresAt && coupon.expiresAt < new Date()) {
        coupon.status = 'expired';
        await coupon.save();
        coupon = null;
      }
      if (coupon) {
        effectivePrice = coupon.discountType === 'percent'
          ? Math.round(r.totalPrice * (1 - coupon.discountPercent / 100))
          : Math.max(0, r.totalPrice - coupon.discountAmount);
        r.appliedCouponId = coupon._id;
        r.discountAmount = r.totalPrice - effectivePrice; // 統一存實際折抵金額，不論券的類型
        discountApplied = true;
        await r.save();

        if (effectivePrice === 0) {
          // Full discount — no ECPay needed
          coupon.status = 'used';
          coupon.usedAt = new Date();
          coupon.usedForReservationId = r._id;
          await coupon.save();
          r.paymentStatus = 'paid';
          r.status = 'completed';
          r.unpaidExit = false;
          r.paidAt = new Date();
          await r.save();
          return res.json({ skip: true });
        }
      }
    } else if (discountCode) {
      const dc = await checkDiscountCode(discountCode);
      if (!dc) return res.status(409).json({ error: '折扣碼無效、已過期或已達使用上限' });

      const discount = discountCodeValue(dc, r.totalPrice);
      effectivePrice = Math.max(0, r.totalPrice - discount);
      r.appliedDiscountCode = dc.code;
      r.discountAmount = discount;
      discountApplied = true;
      await r.save();

      if (effectivePrice === 0) {
        // Full discount — no gateway roundtrip, so count usage right away
        await DiscountCode.updateOne({ _id: dc._id }, { $inc: { usedCount: 1 } });
        r.paymentStatus = 'paid';
        r.status = 'completed';
        r.unpaidExit = false;
        r.paidAt = new Date();
        await r.save();
        return res.json({ skip: true });
      }
    }

    // 這次付款沒有套用折扣券/折扣碼（或套用失敗）：清掉上一次放棄的付款嘗試殘留的折扣
    // 紀錄，避免這次明明收全額，付款成功時卻誤把舊折扣券標記已使用、或讓折扣碼用量白白 +1
    if (!discountApplied && (r.appliedCouponId || r.appliedDiscountCode || r.discountAmount)) {
      r.appliedCouponId = null;
      r.appliedDiscountCode = '';
      r.discountAmount = 0;
      await r.save();
    }

    // Build payment order with effective price (may be discounted)
    const reservationForPayment = effectivePrice !== r.totalPrice
      ? { ...r.toObject(), totalPrice: effectivePrice }
      : r;

    // 這筆預約的場地綁定哪一組收款帳號（見 Venue.newebpayAccount/linepayAccount）
    const venueForPayment = await Venue.findById(r.venueId).lean();

    if (req.body.method === 'linepay') {
      const lpAccount = venueForPayment?.linepayAccount === 2 ? 2 : 1;
      const { transactionId, paymentUrl } = await requestLinePay(reservationForPayment, lpAccount);
      r.paymentRef = transactionId;
      r.paymentMethod = 'linepay';
      r.paymentAccount = lpAccount;
      r.linepayPendingAmount = reservationForPayment.totalPrice; // Confirm 時原封不動沿用，不重新計算
      await r.save();
      return res.json({ redirectUrl: paymentUrl });
    }

    const nbAccount = venueForPayment?.newebpayAccount === 2 ? 2 : 1;
    const customerSetting = await CustomerSetting.findOne({ lineUserId: req.liffUser.lineUserId }).lean();
    const { params, apiUrl, tradeNo } = createOrderParams(reservationForPayment, customerSetting?.email, nbAccount);
    r.paymentRef = tradeNo;
    r.paymentMethod = 'newebpay';
    r.paymentAccount = nbAccount;
    await r.save();

    res.json({ form: { action: apiUrl, fields: params } });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/reservations/:id/qr ─────────────────────────────────────────
router.get('/reservations/:id/qr', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id).lean();
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.lineUserId !== req.liffUser.lineUserId)
      return res.status(403).json({ error: 'Forbidden' });
    // walkin_short: QR stays valid for the whole session (no fixed window)
    const validFrom  = r.mode === 'walkin_short' || !r.expectedCheckIn ? null
      : new Date(r.expectedCheckIn.getTime() - 10 * 60 * 1000);
    const validUntil = r.mode === 'walkin_short' || !r.expectedCheckIn ? null
      : new Date(r.expectedCheckIn.getTime() + 30 * 60 * 1000);
    res.json({ qrToken: r.qrToken, validFrom, validUntil, status: r.status, mode: r.mode });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/liff/reservations/:id/checkout ──────────────────────────────────
router.post('/reservations/:id/checkout', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id);
    if (!r) return res.status(404).json({ error: 'Not found' });
    if (r.lineUserId !== req.liffUser.lineUserId)
      return res.status(403).json({ error: 'Forbidden' });
    if (r.status !== 'checked_in')
      return res.status(400).json({ error: '只有進場中的預約可以出場' });

    // Require payment when there is a non-zero charge
    if (r.totalPrice > 0 && r.paymentStatus !== 'paid') {
      return res.status(402).json({ error: '請先完成付款才能出場', requiresPayment: true });
    }

    r.status = 'completed';
    if (r.totalPrice <= 0) r.paymentStatus = 'free';
    await r.save();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/liff/checkin ─────────────────────────────────────────────────────
// 供門閘機台呼叫（不需 LIFF 用戶 auth）
// body: { qrToken, action?: 'enter'|'exit' }
router.post('/checkin', async (req, res) => {
  try {
    const { qrToken, action } = req.body;
    if (!qrToken) return res.status(400).json({ error: 'qrToken required' });
    const r = await Reservation.findOne({ qrToken });
    if (!r) return res.status(404).json({ error: '無效的 QR Code' });
    if (r.status === 'cancelled')
      return res.status(409).json({ error: '此預約已取消' });
    if (r.status === 'completed')
      return res.status(409).json({ error: '此預約已完成' });

    // 出場掃碼：checked_in → completed（未付款則標記 unpaidExit）
    if (action === 'exit') {
      if (r.status !== 'checked_in')
        return res.status(409).json({ error: '尚未入場，無法出場' });
      if (r.totalPrice > 0 && r.paymentStatus !== 'paid') {
        r.unpaidExit = true;
      }
      r.status = 'completed';
      await r.save();
      return res.json({ ok: true, status: 'completed', unpaidExit: r.unpaidExit, reservation: r });
    }

    // 入場或臨時再入場
    if (r.status === 'checked_in')
      return res.json({ ok: true, status: 'checked_in', reservation: r });
    if (r.status !== 'confirmed')
      return res.status(409).json({ error: '此預約狀態不允許進場' });
    const now = new Date();
    if (r.expectedCheckIn) {
      const validFrom  = new Date(r.expectedCheckIn.getTime() - 10 * 60 * 1000);
      const validUntil = new Date(r.expectedCheckIn.getTime() + 30 * 60 * 1000);
      if (now > validUntil) {
        r.status = 'cancelled';
        await r.save();
        return res.status(409).json({ error: '進場時間已過，預約已自動取消' });
      }
      if (now < validFrom)
        return res.status(409).json({ error: `進場時間尚未到，最早可於 ${validFrom.toLocaleTimeString('zh-TW')} 進場` });
    }
    r.status = 'checked_in';
    await r.save();
    res.json({ ok: true, status: 'checked_in', reservation: r });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/tasks ────────────────────────────────────────────────────────
router.get('/tasks', liffAuth, async (req, res) => {
  try {
    const lineUserId = req.liffUser.lineUserId;
    const tasks = await Task.find({ status: 'open' }).sort({ createdAt: -1 }).lean();

    // Find user's submissions for these tasks
    const taskIds = tasks.map(t => t._id);
    const submissions = await TaskSubmission.find({ taskId: { $in: taskIds }, lineUserId }).lean();
    const subMap = {};
    submissions.forEach(s => { subMap[s.taskId.toString()] = s; });

    const tasksWithSub = tasks.map(t => ({
      ...t,
      mySubmission: subMap[t._id.toString()] || null
    }));

    // Check if user has a currently checked-in reservation
    const checkedInRes = await Reservation.findOne({ lineUserId, status: 'checked_in' }).lean();

    res.json({
      tasks: tasksWithSub,
      checkedInReservationId: checkedInRes ? checkedInRes._id : null,
      myLineUserId: lineUserId
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/liff/tasks/:id/accept ───────────────────────────────────────────
router.post('/tasks/:id/accept', liffAuth, async (req, res) => {
  try {
    const lineUserId = req.liffUser.lineUserId;

    // Verify user has a checked-in reservation
    const checkedIn = await Reservation.findOne({ lineUserId, status: 'checked_in' }).lean();
    if (!checkedIn) return res.status(403).json({ error: '只有在場中的用戶才能承接任務' });

    const task = await Task.findById(req.params.id);
    if (!task || task.status !== 'open') return res.status(404).json({ error: '任務不存在或已關閉' });

    // First-come-first-served locking
    if (task.acceptedBy && task.acceptedBy !== lineUserId) {
      return res.status(409).json({ error: '此任務已被他人承接' });
    }

    // Already accepted by this user — idempotent
    if (task.acceptedBy === lineUserId) {
      return res.json({ ok: true });
    }

    task.acceptedBy = lineUserId;
    task.acceptorName = req.liffUser.displayName;
    task.acceptedAt = new Date();
    await task.save();

    // Push LINE confirmation message
    try {
      await pushMessage(lineUserId, `✅ 您已成功接取任務「${task.title}」！\n請到預約系統的「任務」頁面查看詳情，並於截止前完成任務拍照上傳。`);
    } catch (e) {
      console.error('[liff] pushMessage after accept failed:', e.message);
    }

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/liff/tasks/:id/submit ───────────────────────────────────────────
router.post('/tasks/:id/submit', liffAuth, async (req, res) => {
  try {
    const { photoBase64, note, reservationId } = req.body;
    if (!photoBase64) return res.status(400).json({ error: '請上傳任務完成照片' });

    const lineUserId = req.liffUser.lineUserId;

    // Verify user has a checked-in reservation
    const checkedIn = await Reservation.findOne({ lineUserId, status: 'checked_in' }).lean();
    if (!checkedIn) return res.status(403).json({ error: '只有在場中的用戶才能提交任務' });

    const task = await Task.findById(req.params.id).lean();
    if (!task || task.status !== 'open') return res.status(404).json({ error: '任務不存在或已關閉' });

    // Verify submitter is the task acceptor
    if (task.acceptedBy && task.acceptedBy !== lineUserId) {
      return res.status(403).json({ error: '此任務由他人承接，無法提交' });
    }

    // Upsert submission (allow re-submission only if rejected)
    const existing = await TaskSubmission.findOne({ taskId: req.params.id, lineUserId });
    if (existing && existing.status === 'pending') {
      return res.status(409).json({ error: '您已提交此任務，等待審核中' });
    }
    if (existing && existing.status === 'approved') {
      return res.status(409).json({ error: '此任務已審核通過' });
    }

    const subData = {
      taskId: req.params.id,
      lineUserId,
      displayName: req.liffUser.displayName,
      pictureUrl: req.liffUser.pictureUrl,
      reservationId: reservationId || checkedIn._id,
      status: 'pending',
      photoBase64,
      note: note || ''
    };

    if (existing) {
      Object.assign(existing, subData);
      await existing.save();
      res.json({ ok: true, submission: existing });
    } else {
      const sub = await TaskSubmission.create(subData);
      res.json({ ok: true, submission: sub });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── GET /api/liff/coupons ─────────────────────────────────────────────────────
router.get('/coupons', liffAuth, async (req, res) => {
  try {
    const coupons = await Coupon.find({
      lineUserId: req.liffUser.lineUserId, status: 'valid',
      $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }]
    }).sort({ createdAt: -1 }).lean();
    res.json(coupons);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Hour Packages ────────────────────────────────────────────────────────────
const HourPackage  = require('../models/HourPackage');
const HourPurchase = require('../models/HourPurchase');
const { createHourOrderParams: _ecpayHourOrder }   = require('../services/ecpayService');
const { createHourOrderParams: _newebpayHourOrder } = require('../services/newebpayService');
const createHourOrderParams = (purchase, email) =>
  (process.env.PAYMENT_GATEWAY || 'newebpay').toLowerCase() === 'ecpay'
    ? _ecpayHourOrder(purchase)
    : _newebpayHourOrder(purchase, email);

router.get('/hour-packages', async (req, res) => {
  try {
    const pkgs = await HourPackage.find({ isActive: true }).sort({ order: 1, createdAt: 1 });
    res.json(pkgs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.get('/hour-purchases', liffAuth, async (req, res) => {
  try {
    const now = new Date();
    const purchases = await HourPurchase.find({
      lineUserId: req.liffUser.lineUserId,
      paymentStatus: 'paid',
      expiresAt: { $gt: now },
    }).sort({ expiresAt: 1 });
    res.json(purchases);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/hour-purchases', liffAuth, async (req, res) => {
  try {
    const { packageId } = req.body;
    const pkg = await HourPackage.findById(packageId);
    if (!pkg || !pkg.isActive) return res.status(404).json({ error: '方案不存在' });

    const expiresAt = new Date(Date.now() + pkg.validDays * 24 * 60 * 60 * 1000);
    const purchase = await HourPurchase.create({
      lineUserId:    req.liffUser.lineUserId,
      packageId:     pkg._id,
      packageName:   pkg.name,
      totalMinutes:  pkg.hours * 60,
      usedMinutes:   0,
      totalPrice:    pkg.price,
      paymentStatus: 'unpaid',
      expiresAt,
    });

    const customerSetting = await CustomerSetting.findOne({ lineUserId: req.liffUser.lineUserId }).lean();
    const { params, apiUrl, tradeNo } = createHourOrderParams(purchase, customerSetting?.email);
    purchase.paymentRef = tradeNo;
    await purchase.save();

    res.json({ form: { action: apiUrl, fields: params } });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/reservations/:id/pay-with-hours', liffAuth, async (req, res) => {
  try {
    const r = await Reservation.findById(req.params.id);
    if (!r) return res.status(404).json({ error: '預約不存在' });
    if (r.lineUserId !== req.liffUser.lineUserId) return res.status(403).json({ error: '無權限' });
    if (r.paymentStatus === 'paid') return res.status(400).json({ error: '已付款' });
    if (r.totalPrice <= 0) return res.status(400).json({ error: '此預約不需付款' });
    // 策略二整天方案不開放時數折抵（划不來），伺服器端強制檢查，非僅前端阻擋
    if (r.strategy === 2 && r.durationMinutes === 0)
      return res.status(400).json({ error: '整天方案用時數折抵不划算，請直接結帳即可，謝謝' });

    const startMs  = new Date(r.startTime || r.expectedCheckIn || r.createdAt).getTime();
    const endMs    = new Date(r.endTime   || r.expectedCheckOut || (startMs + 60 * 60 * 1000)).getTime();
    const neededMinutes = Math.ceil((endMs - startMs) / 60000);

    const now = new Date();
    const purchases = await HourPurchase.find({
      lineUserId:    req.liffUser.lineUserId,
      paymentStatus: 'paid',
      expiresAt:     { $gt: now },
    }).sort({ expiresAt: 1 });

    const totalRemaining = purchases.reduce((s, p) => s + (p.totalMinutes - p.usedMinutes), 0);
    if (totalRemaining < neededMinutes) {
      return res.status(400).json({ error: '時數不足', neededMinutes, remainingMinutes: totalRemaining });
    }

    let toDeduct = neededMinutes;
    for (const p of purchases) {
      if (toDeduct <= 0) break;
      const avail = p.totalMinutes - p.usedMinutes;
      const use   = Math.min(avail, toDeduct);
      p.usedMinutes += use;
      toDeduct -= use;
      await p.save();
    }

    r.paymentStatus = 'paid';
    r.status        = 'completed';
    r.paidAt        = new Date();
    r.unpaidExit    = false; // 補款成功，清除「先離場未付款」標記（其他付款管道都有做，這裡原本漏了）
    // 時數折抵：金額已在購買時數當下收過款，這筆預約本身沒有新收到現金，
    // 實收營收計算時視為全額折抵（discountAmount = totalPrice），但原價仍計入「總預計營收」
    r.discountAmount = r.totalPrice;
    r.hourCreditMinutes = neededMinutes;
    await r.save();

    res.json({ ok: true, deductedMinutes: neededMinutes });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
