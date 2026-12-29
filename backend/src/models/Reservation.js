const mongoose = require('mongoose');

const ReservationSchema = new mongoose.Schema({
  lineUserId:       { type: String, required: true },
  displayName:      { type: String, default: '' },
  pictureUrl:       { type: String, default: '' },
  venueId:          { type: mongoose.Schema.Types.ObjectId, ref: 'Venue', required: true },
  venueName:        { type: String, default: '' },
  date:             { type: Date, required: true },
  planId:           { type: mongoose.Schema.Types.ObjectId, ref: 'VenuePlan' },
  planName:         { type: String, default: '' },
  slots:            [{ type: String }],
  totalPrice:       { type: Number, default: 0 },
  expectedCheckIn:  { type: Date },
  expectedCheckOut: { type: Date },
  status:           { type: String, enum: ['confirmed', 'checked_in', 'completed', 'cancelled'], default: 'confirmed' },
  noShow:           { type: Boolean, default: false }, // 超過入場時間 30 分鐘被系統自動取消（非用戶/後台手動取消）
  paymentStatus:    { type: String, enum: ['free', 'unpaid', 'paid'], default: 'unpaid' },
  unpaidExit:       { type: Boolean, default: false },
  paymentRef:       { type: String, default: '' },
  paymentMethod:    { type: String, enum: ['newebpay', 'linepay'], default: 'newebpay' },
  paymentAccount:   { type: Number, enum: [1, 2], default: 1 }, // 這筆付款實際用的是哪一組收款帳號（對應場地的 newebpayAccount/linepayAccount）
  linepayPendingAmount: { type: Number, default: 0 }, // LINE Pay Request 當下實際送出的金額，Confirm 時原封不動沿用，避免跟 discountAmount 殘留值算出不同金額
  qrToken:          { type: String, default: '' },
  note:             { type: String, default: '' },
  reminderSentAt:   { type: Date, default: null },
  mode:             { type: String, enum: ['normal', 'walkin_short'], default: 'normal' },
  appliedCouponId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Coupon', default: null },
  appliedDiscountCode: { type: String, default: '' },
  discountAmount:   { type: Number, default: 0 },
  hourCreditMinutes: { type: Number, default: 0 }, // 用預購時數折抵時，實際折抵的分鐘數
  paidAt:           { type: Date, default: null },
  createdAt:        { type: Date, default: Date.now },
  // ── 策略二欄位 ───────────────────────────────────────────────────────────────
  strategy:         { type: Number, enum: [1, 2], default: 1 },
  startTime:        { type: Date, default: null },
  endTime:          { type: Date, default: null },
  durationMinutes:  { type: Number, default: 0 },
  durationPlanId:   { type: mongoose.Schema.Types.ObjectId, ref: 'DurationPlan', default: null },
  durationPlanName: { type: String, default: '' }
});

module.exports = mongoose.model('Reservation', ReservationSchema);
