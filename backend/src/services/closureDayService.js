const ClosureDay = require('../models/ClosureDay');

// dateStr: 'YYYY-MM-DD'（或可被 new Date() 解析的字串）
// venueId（選填）：有帶就同時比對「全站公休」跟「該場地專屬公休」，沒帶就只比對全站公休
// 回傳 { reason } 或 null（該日/該場地非公休）
async function getActiveClosure(dateStr, venueId) {
  const date = new Date(dateStr);
  const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dateEnd   = new Date(dateStart.getTime() + 24 * 60 * 60 * 1000);
  const venueMatch = venueId ? { $in: [null, venueId] } : null;
  const closure = await ClosureDay.findOne({
    isActive: true,
    date: { $gte: dateStart, $lt: dateEnd },
    venueId: venueMatch
  }).lean();
  return closure ? { reason: closure.reason } : null;
}

module.exports = { getActiveClosure };
