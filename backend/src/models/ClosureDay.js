const mongoose = require('mongoose');

const ClosureDaySchema = new mongoose.Schema({
  date:      { type: Date, required: true },
  reason:    { type: String, required: true },
  isActive:  { type: Boolean, default: true },
  // venueId 為 null／未設定 = 全站公休（所有場地）；有指定則只影響該場地
  venueId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Venue', default: null },
  venueName: { type: String, default: '' }, // 空字串＝全站，僅為後台顯示方便而冗存
  createdAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('ClosureDay', ClosureDaySchema);
