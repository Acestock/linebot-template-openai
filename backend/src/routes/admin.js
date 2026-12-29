const express = require('express');
const dbService = require('../services/dbService');
const {
  pushMessage, pushLineMessage, pushOrderCard,
  getRichMenuTemplates, createRichMenu, createRichMenuRaw, listRichMenus,
  deleteRichMenuById, setDefaultRichMenuById, cancelDefaultRichMenuAll,
  getRichMenu, getDefaultRichMenuId,
  uploadRichMenuImageFromUrl, getRichMenuImageBuffer, uploadRichMenuImageBuffer
} = require('../services/lineService');
const sheetService = require('../services/sheetService');
const BusinessProfile = require('../models/BusinessProfile');
const Template = require('../models/Template');
const Keyword = require('../models/Keyword');
const ProductCard = require('../models/ProductCard');
const Label = require('../models/Label');
const CustomerLabel = require('../models/CustomerLabel');
const FAQ = require('../models/FAQ');
const OrderItem = require('../models/OrderItem');
const Order = require('../models/Order');
const CalendarEvent = require('../models/CalendarEvent');
const CustomerSetting = require('../models/CustomerSetting');
const Message = require('../models/Message');
const AIUsageLog = require('../models/AIUsageLog');
const openaiService = require('../services/openaiService');
const { summarizeConversation } = openaiService;
const sseService = require('../services/sseService');
const autoReplyService = require('../services/autoReplyService');
const { buildScheduleContext, getUpcomingEvents } = require('../services/calendarService');
const Task = require('../models/Task');
const TaskSubmission = require('../models/TaskSubmission');
const Coupon = require('../models/Coupon');

const router = express.Router();

// ─── SSE (real-time push) ─────────────────────────────────────────────────────

// GET /api/sse
router.get('/sse', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no'); // prevent Nginx/Railway buffering
  res.flushHeaders();

  res.write('data: {"type":"connected"}\n\n');
  sseService.addClient(res);

  // heartbeat every 25s to keep the connection alive through proxies
  const heartbeat = setInterval(() => {
    res.write(':heartbeat\n\n');
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseService.removeClient(res);
  });
});

// ─── Conversations (user-grouped view) ───────────────────────────────────────

// GET /api/conversations
router.get('/conversations', async (req, res) => {
  try {
    const groups = await Message.aggregate([
      { $sort: { createdAt: 1 } },
      {
        $group: {
          _id: '$lineUserId',
          displayName: { $last: '$displayName' },
          latestAt: { $last: '$createdAt' },
          statuses: { $push: '$status' },
          allMessages: {
            $push: { _id: '$_id', userMessage: '$userMessage', createdAt: '$createdAt', status: '$status', urgency: '$urgency', intent: '$intent' }
          },
          lastRepliedMsg: {
            $last: {
              $cond: [{ $eq: ['$status', 'replied'] }, '$selectedReply', null]
            }
          }
        }
      },
      {
        $addFields: {
          lineUserId: '$_id',
          pendingMessages: {
            $filter: {
              input: '$allMessages',
              as: 'm',
              cond: { $eq: ['$$m.status', 'pending'] }
            }
          }
        }
      },
      {
        $addFields: {
          pendingCount: { $size: '$pendingMessages' },
          urgency: {
            $cond: [
              { $in: ['angry', { $map: { input: '$pendingMessages', as: 'pm', in: '$$pm.urgency' } }] },
              'angry',
              { $cond: [
                { $in: ['urgent', { $map: { input: '$pendingMessages', as: 'pm', in: '$$pm.urgency' } }] },
                'urgent',
                'normal'
              ]}
            ]
          },
          intent: {
            $cond: [
              { $in: ['purchase', { $map: { input: '$pendingMessages', as: 'pm', in: '$$pm.intent' } }] },
              'purchase',
              'none'
            ]
          },
          status: {
            $cond: [
              {
                $gt: [
                  {
                    $size: {
                      $filter: { input: '$statuses', as: 's', cond: { $eq: ['$$s', 'pending'] } }
                    }
                  },
                  0
                ]
              },
              'pending',
              {
                $cond: [
                  {
                    $gt: [
                      {
                        $size: {
                          $filter: { input: '$statuses', as: 's', cond: { $eq: ['$$s', 'processing'] } }
                        }
                      },
                      0
                    ]
                  },
                  'processing',
                  { $arrayElemAt: ['$statuses', -1] }
                ]
              }
            ]
          }
        }
      },
      {
        $addFields: {
          sortOrder: {
            $switch: {
              branches: [
                { case: { $eq: ['$status', 'pending'] }, then: 0 },
                { case: { $eq: ['$status', 'processing'] }, then: 1 },
                { case: { $eq: ['$status', 'failed'] }, then: 2 }
              ],
              default: 3
            }
          }
        }
      },
      { $project: { statuses: 0, allMessages: 0 } },
      // pending first, then by latest message time desc
      { $sort: { sortOrder: 1, latestAt: -1 } },
      // Join per-user auto-reply setting
      {
        $lookup: {
          from: 'customersettings',
          localField: 'lineUserId',
          foreignField: 'lineUserId',
          as: 'settingArr'
        }
      },
      {
        $addFields: {
          autoReplyEnabled: {
            $cond: [
              { $gt: [{ $size: '$settingArr' }, 0] },
              { $arrayElemAt: ['$settingArr.autoReplyEnabled', 0] },
              true
            ]
          }
        }
      },
      { $project: { settingArr: 0 } }
    ]);
    res.json(groups);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/conversations/:lineUserId/suggest
router.post('/conversations/:lineUserId/suggest', async (req, res) => {
  try {
    const { lineUserId } = req.params;
    const pendingMsgs = await Message.find({ lineUserId, status: 'pending' })
      .sort({ createdAt: 1 })
      .lean();

    if (pendingMsgs.length === 0) {
      return res.json({ aiReplies: ['', '', ''] });
    }

    const combinedText = pendingMsgs.map(m => m.userMessage).join('\n---\n');
    const hasPurchaseIntent = pendingMsgs.some(m => m.intent === 'purchase');
    const hasSchedulingIntent = pendingMsgs.some(m => m.intent === 'scheduling');
    const effectiveIntent = hasPurchaseIntent ? 'purchase' : hasSchedulingIntent ? 'scheduling' : 'none';

    const [bp, faqs, setting] = await Promise.all([
      BusinessProfile.findOne().lean(),
      FAQ.find({ isActive: true }).sort({ order: 1 }).lean(),
      CustomerSetting.findOne({ lineUserId }).lean()
    ]);
    const conversationSummary = setting?.conversationSummary || '';

    let scheduleContext = '';
    if (hasSchedulingIntent && bp?.appointmentReplyEnabled) {
      const upcomingEvents = await getUpcomingEvents();
      scheduleContext = buildScheduleContext(bp.workingHours, upcomingEvents);
    }

    const aiReplies = await openaiService.generateReplies(
      combinedText, bp, effectiveIntent, faqs, conversationSummary, scheduleContext
    );
    res.json({ aiReplies, intent: effectiveIntent });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/conversations/:lineUserId/reply
router.post('/conversations/:lineUserId/reply', async (req, res) => {
  try {
    const { lineUserId } = req.params;
    const { selectedReply } = req.body;
    // Cancel any pending auto-reply timer so it doesn't send a duplicate
    autoReplyService.cancel(lineUserId);
    if (!selectedReply) return res.status(400).json({ error: 'selectedReply is required' });

    const pendingMsgs = await Message.find({ lineUserId, status: { $in: ['pending', 'processing'] } });
    if (pendingMsgs.length === 0) return res.status(400).json({ error: 'No pending messages' });

    await Message.updateMany(
      { lineUserId, status: { $in: ['pending', 'processing'] } },
      { $set: { status: 'processing' } }
    );

    try {
      await pushMessage(lineUserId, selectedReply);

      const repliedAt = new Date();
      await Message.updateMany(
        { lineUserId, status: 'processing' },
        { $set: { status: 'replied', selectedReply, repliedAt, errorMessage: '' } }
      );

      // Google Sheet sync: append a row for each replied message, grouped by customer
      const updatedMsgs = await Message.find({ lineUserId, status: 'replied', repliedAt }).lean();
      for (const msg of updatedMsgs) {
        sheetService.appendCustomerRow(msg).then(() => {
          Message.findByIdAndUpdate(msg._id, { syncedToSheet: true }).catch(() => {});
        }).catch((err) => {
          console.error('[Admin] Sheet sync failed:', err.message);
        });
      }

      res.json({ success: true });

      // Async: update conversation summary (do not block response)
      (async () => {
        try {
          const recentMsgs = await Message.find({ lineUserId })
            .sort({ createdAt: -1 }).limit(20).lean();
          const displayName = recentMsgs[0]?.displayName || '';
          const existing = await CustomerSetting.findOne({ lineUserId }).lean();
          const newSummary = await summarizeConversation(
            recentMsgs.reverse(), existing?.conversationSummary || '', displayName
          );
          await CustomerSetting.findOneAndUpdate(
            { lineUserId },
            { conversationSummary: newSummary, summaryUpdatedAt: new Date() },
            { upsert: true }
          );
        } catch (e) {
          console.error('[Admin] Summary update failed:', e.message);
        }
      })();
    } catch (lineErr) {
      const errMsg = lineErr.message || 'LINE API error';
      await Message.updateMany(
        { lineUserId, status: 'processing' },
        { $set: { status: 'failed', errorMessage: errMsg } }
      );
      res.status(502).json({ error: errMsg });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/conversations/:lineUserId/skip
router.patch('/conversations/:lineUserId/skip', async (req, res) => {
  try {
    const { lineUserId } = req.params;
    await Message.updateMany(
      { lineUserId, status: { $in: ['pending', 'processing'] } },
      { $set: { status: 'failed', errorMessage: 'Skipped by admin' } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Messages ────────────────────────────────────────────────────────────────

// GET /api/messages
router.get('/messages', async (req, res) => {
  try {
    const messages = await dbService.getMessages();
    res.json(messages);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/messages/:id
router.get('/messages/:id', async (req, res) => {
  try {
    const msg = await dbService.getMessageById(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found' });
    res.json(msg);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/messages/:id/send
router.post('/messages/:id/send', async (req, res) => {
  try {
    const { selectedReply } = req.body;
    if (!selectedReply) {
      return res.status(400).json({ error: 'selectedReply is required' });
    }

    const msg = await dbService.getMessageById(req.params.id);
    if (!msg) return res.status(404).json({ error: 'Message not found' });

    if (!['pending', 'failed'].includes(msg.status)) {
      return res.status(400).json({ error: `Cannot send message with status: ${msg.status}` });
    }

    await dbService.updateMessage(req.params.id, { status: 'processing', selectedReply });

    try {
      await pushMessage(msg.lineUserId, selectedReply);

      const updated = await dbService.updateMessage(req.params.id, {
        status: 'replied',
        selectedReply,
        repliedAt: new Date(),
        errorMessage: ''
      });

      sheetService.appendCustomerRow(updated).then(() => {
        dbService.updateMessage(req.params.id, { syncedToSheet: true });
      }).catch((err) => {
        console.error('[Admin] Sheet sync failed:', err.message);
      });

      res.json({ success: true, message: updated });
    } catch (lineErr) {
      const errMsg = lineErr.message || 'LINE API error';
      await dbService.updateMessage(req.params.id, { status: 'failed', errorMessage: errMsg });
      res.status(502).json({ error: errMsg });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/messages/:id/skip
router.patch('/messages/:id/skip', async (req, res) => {
  try {
    const updated = await dbService.updateMessage(req.params.id, {
      status: 'failed',
      errorMessage: 'Skipped by admin'
    });
    if (!updated) return res.status(404).json({ error: 'Message not found' });
    res.json({ success: true, message: updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/stats
router.get('/stats', async (req, res) => {
  try {
    const stats = await dbService.getTodayStats();
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Order Items (品項目錄) ───────────────────────────────────────────────────

router.get('/order-items', async (req, res) => {
  try { res.json(await OrderItem.find().sort({ order: 1, createdAt: 1 })); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/order-items', async (req, res) => {
  try {
    const { name, description, price, unit, order } = req.body;
    if (!name || !price) return res.status(400).json({ error: 'name and price required' });
    res.status(201).json(await OrderItem.create({ name, description, price, unit, order: order || 0 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.put('/order-items/:id', async (req, res) => {
  try {
    const { name, description, price, unit, isActive, order } = req.body;
    const item = await OrderItem.findByIdAndUpdate(
      req.params.id, { name, description, price, unit, isActive, order }, { new: true }
    );
    if (!item) return res.status(404).json({ error: 'not found' });
    res.json(item);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/order-items/:id', async (req, res) => {
  try {
    await OrderItem.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/orders/send-card — send order card to a customer (MUST be before /orders/:id)
router.post('/orders/send-card', async (req, res) => {
  try {
    const { lineUserId } = req.body;
    if (!lineUserId) return res.status(400).json({ error: 'lineUserId required' });
    const [items, bp] = await Promise.all([
      OrderItem.find({ isActive: true }).sort({ order: 1 }).lean(),
      BusinessProfile.findOne().lean()
    ]);
    if (items.length === 0) return res.status(400).json({ error: '尚未設定任何品項，請先至設定新增' });
    await pushOrderCard(lineUserId, items, bp?.shopName || '');
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Orders (訂單管理) ────────────────────────────────────────────────────────

router.get('/orders', async (req, res) => {
  try {
    const { status } = req.query;
    const filter = status ? { status } : {};
    res.json(await Order.find(filter).sort({ createdAt: -1 }).limit(200));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/orders/:id', async (req, res) => {
  try {
    const { status, note, items } = req.body;
    const update = {};
    if (status) update.status = status;
    if (note !== undefined) update.note = note;
    if (items) update.items = items;
    const order = await Order.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!order) return res.status(404).json({ error: 'not found' });
    res.json(order);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/orders/:id', async (req, res) => {
  try {
    await Order.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── FAQ ─────────────────────────────────────────────────────────────────────

// GET /api/faqs
router.get('/faqs', async (req, res) => {
  try {
    res.json(await FAQ.find().sort({ order: 1, createdAt: 1 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/faqs
router.post('/faqs', async (req, res) => {
  try {
    const { question, answer, order } = req.body;
    if (!question || !answer) return res.status(400).json({ error: 'question and answer required' });
    res.status(201).json(await FAQ.create({ question, answer, order: order || 0 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/faqs/:id
router.put('/faqs/:id', async (req, res) => {
  try {
    const { question, answer, isActive, order } = req.body;
    const faq = await FAQ.findByIdAndUpdate(
      req.params.id, { question, answer, isActive, order }, { new: true }
    );
    if (!faq) return res.status(404).json({ error: 'not found' });
    res.json(faq);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/faqs/:id
router.delete('/faqs/:id', async (req, res) => {
  try {
    await FAQ.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Labels ──────────────────────────────────────────────────────────────────

// GET /api/labels
router.get('/labels', async (req, res) => {
  try {
    res.json(await Label.find().sort({ createdAt: 1 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/labels
router.post('/labels', async (req, res) => {
  try {
    const { name, color } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    res.status(201).json(await Label.create({ name, color: color || '#2196F3' }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/labels/:id
router.put('/labels/:id', async (req, res) => {
  try {
    const { name, color } = req.body;
    const label = await Label.findByIdAndUpdate(req.params.id, { name, color }, { new: true });
    if (!label) return res.status(404).json({ error: 'Label not found' });
    res.json(label);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/labels/:id  — also remove from all customer assignments
router.delete('/labels/:id', async (req, res) => {
  try {
    await Label.findByIdAndDelete(req.params.id);
    await CustomerLabel.updateMany({}, { $pull: { labelIds: req.params.id } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Customer Labels ──────────────────────────────────────────────────────────

// POST /api/customers/broadcast  — send message to all users with a specific label
// MUST be before /customers/:lineUserId/* routes
router.post('/customers/broadcast', async (req, res) => {
  try {
    const { labelId, message } = req.body;
    if (!labelId || !message || !message.trim()) {
      return res.status(400).json({ error: 'labelId and message are required' });
    }

    // Find all customers with this label
    const assignments = await CustomerLabel.find({ labelIds: labelId }).lean();
    if (assignments.length === 0) {
      return res.json({ sent: 0, failed: 0, total: 0 });
    }

    // Get latest displayName for each user from Message history
    const lineUserIds = assignments.map(a => a.lineUserId);
    const latestMsgs = await Message.aggregate([
      { $match: { lineUserId: { $in: lineUserIds }, displayName: { $exists: true, $ne: '' } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$lineUserId', displayName: { $first: '$displayName' } } }
    ]);
    const nameMap = {};
    for (const m of latestMsgs) nameMap[m._id] = m.displayName;

    let sent = 0;
    let failed = 0;
    const now = new Date();

    for (const a of assignments) {
      try {
        await pushMessage(a.lineUserId, message.trim());
        await Message.create({
          lineUserId: a.lineUserId,
          displayName: nameMap[a.lineUserId] || '',
          userMessage: '',
          replyToken: '',
          aiReplies: [],
          isProactive: true,
          selectedReply: message.trim(),
          status: 'replied',
          repliedAt: now
        });
        sseService.broadcast('new-message', { lineUserId: a.lineUserId });
        sent++;
      } catch {
        failed++;
      }
    }

    res.json({ sent, failed, total: assignments.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/customers/push  — proactive message from admin to customer
// MUST be before /customers/:lineUserId/* routes
router.post('/customers/push', async (req, res) => {
  try {
    const { lineUserId, message, displayName } = req.body;
    if (!lineUserId || !message || !message.trim()) {
      return res.status(400).json({ error: 'lineUserId and message are required' });
    }

    await pushMessage(lineUserId, message.trim());

    await Message.create({
      lineUserId,
      displayName: displayName || '',
      userMessage: '',
      replyToken: '',
      aiReplies: [],
      isProactive: true,
      selectedReply: message.trim(),
      status: 'replied',
      repliedAt: new Date()
    });

    sseService.broadcast('new-message', { lineUserId });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PATCH /api/customers/autoreply  — toggle per-user auto-reply
// MUST be before /customers/:lineUserId/* routes
router.patch('/customers/autoreply', async (req, res) => {
  try {
    const { lineUserId, enabled } = req.body;
    if (!lineUserId || typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'lineUserId and enabled (boolean) are required' });
    }
    await CustomerSetting.findOneAndUpdate(
      { lineUserId },
      { $set: { autoReplyEnabled: enabled } },
      { upsert: true, new: true }
    );
    res.json({ success: true, autoReplyEnabled: enabled });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/customers/:lineUserId/summary
router.get('/customers/:lineUserId/summary', async (req, res) => {
  try {
    const setting = await CustomerSetting.findOne({ lineUserId: req.params.lineUserId }).lean();
    res.json({
      conversationSummary: setting?.conversationSummary || '',
      summaryUpdatedAt: setting?.summaryUpdatedAt || null
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/customers/:lineUserId/summary — manual edit or clear
router.patch('/customers/:lineUserId/summary', async (req, res) => {
  try {
    const { conversationSummary } = req.body;
    await CustomerSetting.findOneAndUpdate(
      { lineUserId: req.params.lineUserId },
      { conversationSummary: conversationSummary || '', summaryUpdatedAt: new Date() },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customers/labels  — bulk map: { [lineUserId]: [labelObj, ...] }
// MUST be before /customers/:lineUserId/* routes
router.get('/customers/labels', async (req, res) => {
  try {
    const assignments = await CustomerLabel.find().populate('labelIds').lean();
    const map = {};
    for (const a of assignments) {
      map[a.lineUserId] = a.labelIds.filter(Boolean);
    }
    res.json(map);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/customers/:lineUserId/labels  — set label list for one customer
router.patch('/customers/:lineUserId/labels', async (req, res) => {
  try {
    const { labelIds } = req.body;
    const doc = await CustomerLabel.findOneAndUpdate(
      { lineUserId: req.params.lineUserId },
      { labelIds: labelIds || [] },
      { upsert: true, new: true }
    ).populate('labelIds');
    res.json(doc.labelIds.filter(Boolean));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Customer History ─────────────────────────────────────────────────────────

// GET /api/customers/:lineUserId/history
router.get('/customers/:lineUserId/history', async (req, res) => {
  try {
    const history = await Message.find({ lineUserId: req.params.lineUserId })
      .sort({ createdAt: 1 })
      .lean();
    res.json(history);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Business Profile (Settings) ─────────────────────────────────────────────

// GET /api/settings
router.get('/settings', async (req, res) => {
  try {
    const profile = await BusinessProfile.findOne();
    res.json(profile || {});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/settings
router.put('/settings', async (req, res) => {
  try {
    const { shopName, industry, products, businessHours, address, faq, toneNote, autoReply, autoReplyDelay, adminLineUserId, liffTitle, brandColor, brandTextColor } = req.body;
    const profile = await BusinessProfile.findOneAndUpdate(
      {},
      { shopName, industry, products, businessHours, address, faq, toneNote, autoReply, autoReplyDelay, adminLineUserId, liffTitle, brandColor, brandTextColor, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json(profile);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Templates ───────────────────────────────────────────────────────────────

// GET /api/templates
router.get('/templates', async (req, res) => {
  try {
    const templates = await Template.find().sort({ order: 1, createdAt: 1 });
    res.json(templates);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/templates
router.post('/templates', async (req, res) => {
  try {
    const { title, content, order } = req.body;
    if (!title || !content) return res.status(400).json({ error: 'title and content are required' });
    const template = await Template.create({ title, content, order: order || 0 });
    res.status(201).json(template);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/templates/:id
router.put('/templates/:id', async (req, res) => {
  try {
    const { title, content, order } = req.body;
    const template = await Template.findByIdAndUpdate(
      req.params.id,
      { title, content, order },
      { new: true }
    );
    if (!template) return res.status(404).json({ error: 'Template not found' });
    res.json(template);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/templates/:id
router.delete('/templates/:id', async (req, res) => {
  try {
    const template = await Template.findByIdAndDelete(req.params.id);
    if (!template) return res.status(404).json({ error: 'Template not found' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Keywords ────────────────────────────────────────────────────────────────

// GET /api/keywords
router.get('/keywords', async (req, res) => {
  try {
    const keywords = await Keyword.find().sort({ order: 1, createdAt: 1 });
    res.json(keywords);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/keywords
router.post('/keywords', async (req, res) => {
  try {
    const { trigger, replyType, reply, cardIds, isActive, order } = req.body;
    if (!trigger) return res.status(400).json({ error: 'trigger is required' });
    if (replyType === 'card' && (!cardIds || cardIds.length === 0)) return res.status(400).json({ error: 'at least one cardId is required for card type' });
    if (replyType !== 'card' && !reply) return res.status(400).json({ error: 'reply is required for text type' });
    const kw = await Keyword.create({
      trigger, replyType: replyType || 'text', reply: reply || '',
      cardIds: cardIds || [], isActive: isActive !== false, order: order || 0
    });
    res.status(201).json(kw);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/keywords/:id
router.put('/keywords/:id', async (req, res) => {
  try {
    const { trigger, replyType, reply, cardIds, isActive, order } = req.body;
    const kw = await Keyword.findByIdAndUpdate(
      req.params.id,
      { trigger, replyType: replyType || 'text', reply: reply || '', cardIds: cardIds || [], isActive, order },
      { new: true }
    );
    if (!kw) return res.status(404).json({ error: 'Keyword not found' });
    res.json(kw);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/keywords/:id
router.delete('/keywords/:id', async (req, res) => {
  try {
    const kw = await Keyword.findByIdAndDelete(req.params.id);
    if (!kw) return res.status(404).json({ error: 'Keyword not found' });
    // 卡片按鈕若觸發此關鍵字，改回外部連結模式（避免留著指向已刪除的關鍵字）
    await ProductCard.updateMany(
      { buttonKeywordId: req.params.id },
      { $set: { buttonActionType: 'url', buttonKeywordId: null } }
    );
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Product Cards ────────────────────────────────────────────────────────────

// GET /api/cards
router.get('/cards', async (req, res) => {
  try {
    res.json(await ProductCard.find().sort({ createdAt: 1 }));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/cards
router.post('/cards', async (req, res) => {
  try {
    const { title, subtitle, imageUrl, imageOnly, imageAspectRatio, priceItems, buttonText, buttonUrl,
            buttonActionType, buttonKeywordId,
            headerBgColor, titleColor, subtitleColor, buttonColor, bodyBgColor,
            template, titleFontSize, subtitleFontSize, priceNameFontSize, priceFontSize,
            titleAlign, subtitleAlign, priceAlign, showDivider, isActive } = req.body;
    if (!title) return res.status(400).json({ error: 'title is required' });
    const card = await ProductCard.create({
      title, subtitle: subtitle || '', imageUrl: imageUrl || '', imageOnly: !!imageOnly,
      imageAspectRatio: imageAspectRatio || '20:13',
      priceItems: priceItems || [], buttonText: buttonText || '', buttonUrl: buttonUrl || '',
      buttonActionType: buttonActionType === 'keyword' ? 'keyword' : 'url',
      buttonKeywordId: buttonActionType === 'keyword' ? (buttonKeywordId || null) : null,
      headerBgColor: headerBgColor || '#ffffff', titleColor: titleColor || '#111111',
      subtitleColor: subtitleColor || '#888888', buttonColor: buttonColor || '#00B900',
      bodyBgColor: bodyBgColor || '#ffffff',
      template: template || 'classic',
      titleFontSize: titleFontSize || 'xl', subtitleFontSize: subtitleFontSize || 'sm',
      priceNameFontSize: priceNameFontSize || 'sm', priceFontSize: priceFontSize || 'sm',
      titleAlign: titleAlign || 'center', subtitleAlign: subtitleAlign || 'center',
      priceAlign: priceAlign || 'start', showDivider: showDivider !== false,
      isActive: isActive !== false
    });
    res.status(201).json(card);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/cards/:id
router.put('/cards/:id', async (req, res) => {
  try {
    const { title, subtitle, imageUrl, imageOnly, imageAspectRatio, priceItems, buttonText, buttonUrl,
            buttonActionType, buttonKeywordId,
            headerBgColor, titleColor, subtitleColor, buttonColor, bodyBgColor,
            template, titleFontSize, subtitleFontSize, priceNameFontSize, priceFontSize,
            titleAlign, subtitleAlign, priceAlign, showDivider, isActive } = req.body;
    if (!title) return res.status(400).json({ error: 'title is required' });
    const card = await ProductCard.findByIdAndUpdate(
      req.params.id,
      { title, subtitle, imageUrl, imageOnly: !!imageOnly, imageAspectRatio: imageAspectRatio || '20:13',
        priceItems, buttonText, buttonUrl,
        buttonActionType: buttonActionType === 'keyword' ? 'keyword' : 'url',
        buttonKeywordId: buttonActionType === 'keyword' ? (buttonKeywordId || null) : null,
        headerBgColor, titleColor, subtitleColor, buttonColor, bodyBgColor,
        template, titleFontSize, subtitleFontSize, priceNameFontSize, priceFontSize,
        titleAlign, subtitleAlign, priceAlign, showDivider, isActive },
      { new: true }
    );
    if (!card) return res.status(404).json({ error: 'Card not found' });
    res.json(card);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/cards/:id  — also remove from all keyword cardIds arrays
router.delete('/cards/:id', async (req, res) => {
  try {
    await ProductCard.findByIdAndDelete(req.params.id);
    // Remove from cardIds arrays; if array becomes empty, reset to text type
    await Keyword.updateMany({ cardIds: req.params.id }, { $pull: { cardIds: req.params.id } });
    await Keyword.updateMany({ cardIds: { $size: 0 }, replyType: 'card' }, { $set: { replyType: 'text' } });
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Calendar ─────────────────────────────────────────────────────────────────

// GET /api/calendar/events?start=ISO&end=ISO
router.get('/calendar/events', async (req, res) => {
  try {
    const { start, end } = req.query;
    const filter = {};
    if (start || end) {
      filter.startDateTime = {};
      if (start) filter.startDateTime.$gte = new Date(start);
      if (end)   filter.startDateTime.$lte = new Date(end);
    }
    const events = await CalendarEvent.find(filter).sort({ startDateTime: 1 }).lean();
    res.json(events);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/calendar/events
router.post('/calendar/events', async (req, res) => {
  try {
    const { title, description, startDateTime, endDateTime, isAllDay, type, color, notifyLineUserId, notifyMinutesBefore } = req.body;
    if (!title || !startDateTime || !endDateTime) return res.status(400).json({ error: '標題與時間為必填' });
    const event = await CalendarEvent.create({
      title, description, startDateTime, endDateTime, isAllDay, type, color, notifyLineUserId, notifyMinutesBefore
    });
    res.json(event);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/calendar/events/:id
router.put('/calendar/events/:id', async (req, res) => {
  try {
    const { title, description, startDateTime, endDateTime, isAllDay, type, color, notifyLineUserId, notifyMinutesBefore } = req.body;
    const event = await CalendarEvent.findByIdAndUpdate(
      req.params.id,
      { title, description, startDateTime, endDateTime, isAllDay, type, color, notifyLineUserId, notifyMinutesBefore, notified: false },
      { new: true }
    );
    if (!event) return res.status(404).json({ error: 'Event not found' });
    res.json(event);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/calendar/events/:id
router.delete('/calendar/events/:id', async (req, res) => {
  try {
    await CalendarEvent.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/calendar/working-hours  — returns full bp (workingHours + appointmentReplyEnabled)
router.get('/calendar/working-hours', async (req, res) => {
  try {
    const bp = await BusinessProfile.findOne().lean();
    res.json({
      workingHours: bp?.workingHours || {},
      appointmentReplyEnabled: bp?.appointmentReplyEnabled || false
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/calendar/working-hours
router.put('/calendar/working-hours', async (req, res) => {
  try {
    const { workingHours, appointmentReplyEnabled } = req.body;
    await BusinessProfile.findOneAndUpdate(
      {},
      { $set: { workingHours, appointmentReplyEnabled } },
      { upsert: true }
    );
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── AI Usage Stats ──────────────────────────────────────────────────────────

// GET /api/ai-usage?days=30
router.get('/ai-usage', async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days) || 30, 90);
    const since = new Date();
    since.setDate(since.getDate() - days);

    const logs = await AIUsageLog.find({ createdAt: { $gte: since } }).lean();

    const totalCost   = logs.reduce((s, l) => s + l.estimatedCostUSD, 0);
    const totalTokens = logs.reduce((s, l) => s + l.totalTokens, 0);
    const totalCalls  = logs.length;

    const byType = {};
    for (const log of logs) {
      if (!byType[log.type]) byType[log.type] = { calls: 0, tokens: 0, costUSD: 0 };
      byType[log.type].calls++;
      byType[log.type].tokens  += log.totalTokens;
      byType[log.type].costUSD += log.estimatedCostUSD;
    }

    // Daily breakdown — last N days
    const daily = {};
    for (const log of logs) {
      const day = log.createdAt.toISOString().slice(0, 10);
      if (!daily[day]) daily[day] = { calls: 0, costUSD: 0 };
      daily[day].calls++;
      daily[day].costUSD += log.estimatedCostUSD;
    }

    // All-time totals
    const allLogs = await AIUsageLog.find().lean();
    const allTimeCost = allLogs.reduce((s, l) => s + l.estimatedCostUSD, 0);

    res.json({ totalCalls, totalTokens, totalCost, byType, daily, days, allTimeCost });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Rich Menu ───────────────────────────────────────────────────────────────

// GET /api/rich-menu/templates
router.get('/rich-menu/templates', (req, res) => {
  res.json(getRichMenuTemplates());
});

// GET /api/rich-menu/list
router.get('/rich-menu/list', async (req, res) => {
  try {
    const menus = await listRichMenus();
    res.json(menus);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/rich-menu/create
router.post('/rich-menu/create', async (req, res) => {
  try {
    const { templateKey, buttons, chatBarText } = req.body;
    if (!templateKey || !buttons) return res.status(400).json({ error: 'templateKey and buttons required' });
    const richMenuId = await createRichMenu({ templateKey, buttons, chatBarText });
    res.json({ richMenuId });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/rich-menu/:id/image — proxy LINE rich menu image (requires auth via token query param for <img> tags)
router.get('/rich-menu/:id/image', async (req, res) => {
  try {
    const { buffer, contentType } = await getRichMenuImageBuffer(req.params.id);
    res.set('Content-Type', contentType);
    res.set('Cache-Control', 'public, max-age=3600');
    res.send(buffer);
  } catch (err) {
    res.status(404).json({ error: 'Image not found' });
  }
});

// POST /api/rich-menu/:id/upload-image — upload image from URL
router.post('/rich-menu/:id/upload-image', async (req, res) => {
  try {
    const { imageUrl } = req.body;
    if (!imageUrl) return res.status(400).json({ error: 'imageUrl required' });
    await uploadRichMenuImageFromUrl(req.params.id, imageUrl);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/rich-menu/:id/set-default
router.post('/rich-menu/:id/set-default', async (req, res) => {
  try {
    await setDefaultRichMenuById(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/rich-menu/default
router.delete('/rich-menu/default', async (req, res) => {
  try {
    await cancelDefaultRichMenuAll();
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/rich-menu/:id
router.delete('/rich-menu/:id', async (req, res) => {
  try {
    await deleteRichMenuById(req.params.id);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/rich-menu/:id/detail — fetch single rich menu definition
router.get('/rich-menu/:id/detail', async (req, res) => {
  try {
    const menu = await getRichMenu(req.params.id);
    res.json(menu);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/rich-menu/:id — update button actions (delete old → recreate with same layout, auto-migrate image)
router.put('/rich-menu/:id', async (req, res) => {
  try {
    const { buttons, chatBarText, imageUrl } = req.body;
    if (!buttons || !Array.isArray(buttons)) return res.status(400).json({ error: 'buttons array required' });

    const existing = await getRichMenu(req.params.id);
    const defaultId = await getDefaultRichMenuId();
    const wasDefault = defaultId === req.params.id;

    // Save old image buffer before deletion so we can re-attach it to the new ID
    const oldImg = await getRichMenuImageBuffer(req.params.id).catch(() => null);

    const newAreas = existing.areas.map((area, i) => {
      const btn = buttons[i] || {};
      let action;
      if (btn.actionType === 'message') {
        action = { type: 'message', label: btn.label || `按鈕${i + 1}`, text: btn.text || btn.label || `按鈕${i + 1}` };
      } else if (btn.actionType === 'postback') {
        action = { type: 'postback', label: btn.label || `按鈕${i + 1}`, data: btn.data || 'action=none', displayText: btn.label || `按鈕${i + 1}` };
      } else {
        action = { type: 'uri', label: btn.label || `按鈕${i + 1}`, uri: btn.uri || 'https://line.me' };
      }
      return { bounds: area.bounds, action };
    });

    await deleteRichMenuById(req.params.id);

    const newId = await createRichMenuRaw({
      size: existing.size,
      selected: true,
      name: chatBarText || existing.chatBarText || '選單',
      chatBarText: chatBarText || existing.chatBarText || '選單',
      areas: newAreas
    });

    // Upload image: use new URL if provided, otherwise re-attach the old image
    if (imageUrl) {
      await uploadRichMenuImageFromUrl(newId, imageUrl);
    } else if (oldImg) {
      await uploadRichMenuImageBuffer(newId, oldImg.buffer, oldImg.contentType);
    }

    if (wasDefault) {
      try { await setDefaultRichMenuById(newId); } catch {}
    }

    res.json({ richMenuId: newId, wasDefault, imagePreserved: !imageUrl && !!oldImg });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Venues ──────────────────────────────────────────────────────────────────
const Venue        = require('../models/Venue');
const { isAccountConfigured: isNewebpayAccountConfigured } = require('../services/newebpayService');
const { isAccountConfigured: isLinepayAccountConfigured }  = require('../services/linepayService');
const VenuePlan    = require('../models/VenuePlan');
const Announcement = require('../models/Announcement');
const Reservation  = require('../models/Reservation');
const BlockedSlot    = require('../models/BlockedSlot');
const ClosureDay      = require('../models/ClosureDay');
const StaffToken     = require('../models/StaffToken');
const DurationPlan   = require('../models/DurationPlan');
const WaitlistRequest = require('../models/WaitlistRequest');
const { checkAndNotifyWaitlist, dateStrFromDate } = require('../services/strategy2Service');

router.get('/venues', async (req, res) => {
  try {
    const venues = await Venue.find().sort({ order: 1, createdAt: 1 }).lean();
    res.json(venues);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/venues', async (req, res) => {
  try {
    const venue = await Venue.create(req.body);
    res.json(venue);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/venues/:id', async (req, res) => {
  try {
    const venue = await Venue.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!venue) return res.status(404).json({ error: 'Not found' });
    res.json(venue);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/venues/:id', async (req, res) => {
  try {
    await Venue.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/payment-accounts — 後台場地設定頁判斷「第二組收款帳號是否已設定」用，
// 只回傳布林值，不會把任何金鑰/密碼內容傳到前端
router.get('/payment-accounts', (req, res) => {
  res.json({
    newebpay: { account2Available: isNewebpayAccountConfigured(2) },
    linepay:  { account2Available: isLinepayAccountConfigured(2) }
  });
});

// ─── Venue Plans ──────────────────────────────────────────────────────────────
router.get('/venues/:venueId/plans', async (req, res) => {
  try {
    const plans = await VenuePlan.find({ venueId: req.params.venueId }).sort({ order: 1 }).lean();
    res.json(plans);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/venues/:venueId/plans', async (req, res) => {
  try {
    const plan = await VenuePlan.create({ ...req.body, venueId: req.params.venueId });
    res.json(plan);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/venues/:venueId/plans/:planId', async (req, res) => {
  try {
    const plan = await VenuePlan.findOneAndUpdate(
      { _id: req.params.planId, venueId: req.params.venueId }, req.body, { new: true }
    );
    if (!plan) return res.status(404).json({ error: 'Not found' });
    res.json(plan);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/venues/:venueId/plans/:planId', async (req, res) => {
  try {
    await VenuePlan.findOneAndDelete({ _id: req.params.planId, venueId: req.params.venueId });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Announcements ────────────────────────────────────────────────────────────
router.get('/announcements', async (req, res) => {
  try {
    const items = await Announcement.find().sort({ createdAt: -1 }).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/announcements', async (req, res) => {
  try {
    const item = await Announcement.create(req.body);
    res.json(item);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/announcements/:id', async (req, res) => {
  try {
    const item = await Announcement.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json(item);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/announcements/:id', async (req, res) => {
  try {
    await Announcement.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Reservation Admin ────────────────────────────────────────────────────────
router.get('/reservations', async (req, res) => {
  try {
    const filter = {};
    if (req.query.venue)  filter.venueId = req.query.venue;
    if (req.query.status) filter.status  = req.query.status;
    if (req.query.date) {
      const d = new Date(req.query.date);
      filter.date = { $gte: d, $lt: new Date(d.getTime() + 24 * 60 * 60 * 1000) };
    }
    if (req.query.search) {
      filter.displayName = { $regex: req.query.search, $options: 'i' };
    }
    const page  = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, parseInt(req.query.limit) || 30);
    const total = await Reservation.countDocuments(filter);
    const items = await Reservation.find(filter)
      .sort({ date: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean();
    res.json({ items, total, page, pages: Math.ceil(total / limit) || 1 });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reservations/day?date=YYYY-MM-DD&venue=<可選>
// 回傳當天所有預約的起訖時間資料，供後台「甘特圖」檢視用。獨立於上面的 /reservations
// 列表 API（不分頁、不套用列表的篩選狀態），不影響既有列表功能。
router.get('/reservations/day', async (req, res) => {
  try {
    const dateStr  = req.query.date || new Date().toISOString().slice(0, 10);
    const dayStart = new Date(dateStr + 'T00:00:00+08:00');
    const dayEnd   = new Date(dateStr + 'T23:59:59.999+08:00');

    const filter = {
      status: { $in: ['confirmed', 'checked_in', 'completed'] },
      $or: [
        { date: { $gte: dayStart, $lte: dayEnd } },
        { startTime: { $gte: dayStart, $lte: dayEnd } }
      ]
    };
    if (req.query.venue) filter.venueId = req.query.venue;

    const items = await Reservation.find(filter).sort({ venueName: 1 }).lean();
    res.json({ date: dateStr, items });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/reservations/:id', async (req, res) => {
  try {
    const before = await Reservation.findById(req.params.id).lean();
    if (!before) return res.status(404).json({ error: 'Not found' });
    const item = await Reservation.findByIdAndUpdate(req.params.id, req.body, { new: true });

    // 策略二：若後台把預約改成取消，釋出容量後檢查是否有候補可通知
    if (item.strategy === 2 && item.status === 'cancelled' && before.status !== 'cancelled' && item.startTime) {
      checkAndNotifyWaitlist(item.venueId, dateStrFromDate(item.startTime)).catch(() => {});
    }

    res.json(item);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── 空位候補（Waitlist）── 後台查看每天有哪些用戶登記了空位提醒 ─────────────────
// GET /api/reservations/waitlist?date=YYYY-MM-DD&venueId=<可選>
router.get('/reservations/waitlist', async (req, res) => {
  try {
    const { date, venueId } = req.query;
    const filter = {};
    if (venueId) filter.venueId = venueId;
    if (date) {
      const TZ_OFFSET_MS = 8 * 60 * 60 * 1000;
      const [y, m, d] = date.split('-').map(Number);
      const dayStart = new Date(Date.UTC(y, m - 1, d) - TZ_OFFSET_MS);
      const dayEnd   = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
      filter.startTime = { $gte: dayStart, $lt: dayEnd };
    }
    const items = await WaitlistRequest.find(filter).sort({ startTime: 1, createdAt: 1 }).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── 預約未到鎖定（No-show lockout）─────────────────────────────────────────────
// GET /api/reservations/no-show-locked — 目前被鎖定（或曾有未到紀錄）的用戶名單
router.get('/reservations/no-show-locked', async (req, res) => {
  try {
    const items = await CustomerSetting.find({ noShowCount: { $gt: 0 } })
      .sort({ bookingLocked: -1, lockedAt: -1, noShowCount: -1 }).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/reservations/no-show-locked/:lineUserId/unlock — 工作人員人工解鎖
// 解鎖同時把未到次數歸零，讓用戶重新獲得 2 次機會（而不是保留次數、下一次未到就馬上再鎖）
router.post('/reservations/no-show-locked/:lineUserId/unlock', async (req, res) => {
  try {
    const cs = await CustomerSetting.findOneAndUpdate(
      { lineUserId: req.params.lineUserId },
      { $set: { bookingLocked: false, noShowCount: 0, lockedAt: null } },
      { new: true }
    );
    if (!cs) return res.status(404).json({ error: '找不到此用戶的紀錄' });
    res.json(cs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/reservations/fix-stale-unpaid-exit — 一次性資料修復
// 「用預購時數折抵」補款成功過去沒有清除 unpaidExit，導致已付款的預約仍被誤判為未結帳
// （擋新預約、用戶端顯示未成功結帳）。找出 status=completed 且已付款但 unpaidExit 還卡在
// true 的舊紀錄，把 unpaidExit 清掉。可重複執行，不會動到真正未付款的紀錄。
router.post('/reservations/fix-stale-unpaid-exit', async (req, res) => {
  try {
    const result = await Reservation.updateMany(
      { status: 'completed', unpaidExit: true, paymentStatus: 'paid' },
      { $set: { unpaidExit: false } }
    );
    res.json({ fixed: result.modifiedCount });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Blocked Slots (包場) ─────────────────────────────────────────────────────
router.get('/blocked-slots', async (req, res) => {
  try {
    const filter = {};
    if (req.query.venueId) filter.venueId = req.query.venueId;
    const items = await BlockedSlot.find(filter).sort({ date: -1, createdAt: -1 }).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/blocked-slots', async (req, res) => {
  try {
    const { venueId, date, slots, eventName, buttonName, accessPassword, capacity } = req.body;
    if (!venueId || !date || !slots || !slots.length) {
      return res.status(400).json({ error: 'venueId, date, slots 為必填' });
    }
    const item = await BlockedSlot.create({
      venueId, date: new Date(date), slots,
      eventName:      eventName      || '',
      buttonName:     buttonName     || '',
      accessPassword: accessPassword || '',
      capacity: Math.max(0, parseInt(capacity, 10) || 0)
    });
    res.json(item);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/blocked-slots/:id', async (req, res) => {
  try {
    await BlockedSlot.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Closure Days（公休日：全站或指定場地）──────────────────────────────────────
// ?venueId=<可選>：有帶就只回傳「該場地專屬」+「全站」的公休日；沒帶回傳全部
router.get('/closure-days', async (req, res) => {
  try {
    const { venueId } = req.query;
    const filter = venueId ? { venueId: { $in: [null, venueId] } } : {};
    const items = await ClosureDay.find(filter).sort({ date: -1, createdAt: -1 }).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// 支援單日（只填 startDate）或區間（startDate～endDate）；區間會依每一天各自新增一筆紀錄，
// 讓既有「查詢單日是否公休」的邏輯完全不用修改。
// venueId（選填）：不帶＝全站公休（所有場地）；帶了＝只影響該場地
router.post('/closure-days', async (req, res) => {
  try {
    const { startDate, endDate, reason, venueId } = req.body;
    if (!startDate || !reason) return res.status(400).json({ error: 'startDate, reason 為必填' });

    const start = new Date(startDate);
    const end = endDate ? new Date(endDate) : start;
    if (isNaN(start) || isNaN(end)) return res.status(400).json({ error: '日期格式錯誤' });
    if (end < start) return res.status(400).json({ error: '結束日期不能早於起始日期' });

    const dayMs = 24 * 60 * 60 * 1000;
    const spanDays = Math.round((end - start) / dayMs) + 1;
    if (spanDays > 90) return res.status(400).json({ error: '一次最多只能設定 90 天' });

    let venueName = '';
    if (venueId) {
      const venue = await Venue.findById(venueId).lean();
      if (!venue) return res.status(404).json({ error: '場地不存在' });
      venueName = venue.name;
    }

    const docs = Array.from({ length: spanDays }, (_, i) =>
      ({ date: new Date(start.getTime() + i * dayMs), reason, venueId: venueId || null, venueName })
    );
    const items = await ClosureDay.insertMany(docs);
    res.json(items);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/closure-days/:id', async (req, res) => {
  try {
    await ClosureDay.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Tasks ────────────────────────────────────────────────────────────────────

function buildTaskFlexMessage(task) {
  const liffId = process.env.LIFF_ID || '';
  const liffUrl = liffId ? `https://liff.line.me/${liffId}?page=tasks` : '';
  return {
    type: 'flex',
    altText: `🎯 限時任務：${task.title}`,
    contents: {
      type: 'bubble',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: '#E67E22',
        contents: [{ type: 'text', text: '🎯 限時任務', color: '#ffffff', weight: 'bold', size: 'md' }]
      },
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: task.title, weight: 'bold', size: 'lg', wrap: true },
          ...(task.description ? [{ type: 'text', text: task.description, size: 'sm', color: '#555555', wrap: true }] : []),
          { type: 'text', text: `完成即獲 $${task.rewardAmount} 折扣券`, size: 'sm', color: '#27AE60', weight: 'bold', margin: 'md' }
        ]
      },
      ...(liffUrl ? {
        footer: {
          type: 'box', layout: 'vertical',
          contents: [{
            type: 'button', style: 'primary', color: '#E67E22',
            action: { type: 'uri', label: '前往任務', uri: liffUrl }
          }]
        }
      } : {})
    }
  };
}

// 建立「您收到折扣券」的 Flex 訊息，附上前往個人任務頁（折扣券列表所在處）的按鈕
function buildCouponFlexMessage(coupon) {
  const liffId = process.env.LIFF_ID || '';
  const liffUrl = liffId ? `https://liff.line.me/${liffId}?page=tasks` : '';
  const desc = coupon.discountType === 'percent'
    ? `${coupon.discountPercent}% 折扣（打${10 - coupon.discountPercent / 10}折）`
    : `折抵 $${coupon.discountAmount}`;
  return {
    type: 'flex',
    altText: `🎁 讀享招待：您收到一張折扣券（${desc}）`,
    contents: {
      type: 'bubble',
      header: {
        type: 'box', layout: 'vertical', backgroundColor: '#C9A882',
        contents: [{ type: 'text', text: '🎁 讀享招待', color: '#ffffff', weight: 'bold', size: 'md' }]
      },
      body: {
        type: 'box', layout: 'vertical', spacing: 'sm',
        contents: [
          { type: 'text', text: desc, weight: 'bold', size: 'lg', color: '#C9A882', wrap: true },
          ...(coupon.note ? [{ type: 'text', text: coupon.note, size: 'sm', color: '#555555', wrap: true }] : []),
          ...(coupon.expiresAt ? [{ type: 'text', text: `使用期限：${new Date(coupon.expiresAt).toLocaleDateString('zh-TW')}`, size: 'xs', color: '#999999', margin: 'md' }] : [])
        ]
      },
      ...(liffUrl ? {
        footer: {
          type: 'box', layout: 'vertical',
          contents: [{
            type: 'button', style: 'primary', color: '#C9A882',
            action: { type: 'uri', label: '查看我的折扣券', uri: liffUrl }
          }]
        }
      } : {})
    }
  };
}

// GET /api/tasks
router.get('/tasks', async (req, res) => {
  try {
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.venueId) filter.venueId = req.query.venueId;
    const tasks = await Task.find(filter).sort({ createdAt: -1 }).lean();
    res.json(tasks);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/tasks  — 建立任務並廣播給在場用戶
router.post('/tasks', async (req, res) => {
  try {
    const { title, description, rewardAmount, venueId, expiresAt } = req.body;
    if (!title || !rewardAmount || !venueId) {
      return res.status(400).json({ error: 'title, rewardAmount, venueId 為必填' });
    }
    const venue = await Venue.findById(venueId).lean();
    if (!venue) return res.status(404).json({ error: '場地不存在' });

    const task = await Task.create({
      title, description: description || '', rewardAmount: Number(rewardAmount),
      venueId, venueName: venue.name, status: 'open',
      expiresAt: expiresAt ? new Date(expiresAt) : null
    });

    // Broadcast to all currently checked-in users at this venue
    const checkedIn = await Reservation.find({ venueId, status: 'checked_in' }).lean();
    const uniqueUsers = [...new Set(checkedIn.map(r => r.lineUserId))];
    const flexMsg = buildTaskFlexMessage(task);
    await Promise.allSettled(uniqueUsers.map(uid =>
      pushLineMessage(uid, flexMsg)
    ));

    res.status(201).json({ task, broadcastCount: uniqueUsers.length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/tasks/:id
router.patch('/tasks/:id', async (req, res) => {
  try {
    const { status } = req.body;
    const task = await Task.findByIdAndUpdate(req.params.id, { status }, { new: true });
    if (!task) return res.status(404).json({ error: 'Task not found' });
    res.json(task);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/tasks/:id
router.delete('/tasks/:id', async (req, res) => {
  try {
    await Task.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/tasks/:id/submissions
router.get('/tasks/:id/submissions', async (req, res) => {
  try {
    const filter = { taskId: req.params.id };
    if (req.query.status) filter.status = req.query.status;
    const submissions = await TaskSubmission.find(filter).sort({ createdAt: -1 }).lean();
    res.json(submissions);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/tasks/:taskId/submissions/:subId  — 審核提交
router.patch('/tasks/:taskId/submissions/:subId', async (req, res) => {
  try {
    const { status, adminNote } = req.body;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ error: 'status 必須為 approved 或 rejected' });
    }
    const sub = await TaskSubmission.findById(req.params.subId);
    if (!sub) return res.status(404).json({ error: 'Submission not found' });
    if (sub.taskId.toString() !== req.params.taskId) {
      return res.status(400).json({ error: 'Task ID mismatch' });
    }

    sub.status = status;
    sub.adminNote = adminNote || '';
    sub.reviewedAt = new Date();
    await sub.save();

    const task = await Task.findById(req.params.taskId).lean();

    if (status === 'approved') {
      await Coupon.create({
        lineUserId: sub.lineUserId,
        displayName: sub.displayName,
        taskId: sub.taskId,
        taskTitle: task ? task.title : '',
        discountAmount: task ? task.rewardAmount : 0,
        status: 'valid'
      });
      await pushMessage(sub.lineUserId, `🎉 任務審核通過！\n您已獲得 $${task ? task.rewardAmount : 0} 折扣券，可在下次付款時折抵使用。`);
    } else {
      const reason = adminNote ? `\n原因：${adminNote}` : '';
      await pushMessage(sub.lineUserId, `😔 任務審核未通過${reason}\n歡迎繼續完成其他任務！`);
    }

    res.json(sub);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/coupons
router.get('/coupons', async (req, res) => {
  try {
    const filter = {};
    if (req.query.lineUserId) filter.lineUserId = req.query.lineUserId;
    if (req.query.status) filter.status = req.query.status;
    const coupons = await Coupon.find(filter).sort({ createdAt: -1 }).lean();
    res.json(coupons);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/coupons — 後台手動發送折扣券給指定客戶（需曾與官方帳號互動過，用 lineUserId 指定）
router.post('/coupons', async (req, res) => {
  try {
    const { lineUserId, displayName, discountType, discountAmount, discountPercent, note, expiresAt } = req.body;
    if (!lineUserId) return res.status(400).json({ error: 'lineUserId 為必填' });

    const type = discountType === 'percent' ? 'percent' : 'amount';
    if (type === 'amount' && !(Number(discountAmount) > 0)) {
      return res.status(400).json({ error: '折抵金額需大於 0' });
    }
    if (type === 'percent' && !(Number(discountPercent) > 0 && Number(discountPercent) < 100)) {
      return res.status(400).json({ error: '折扣百分比需介於 1～99' });
    }

    const coupon = await Coupon.create({
      lineUserId, displayName: displayName || '',
      discountType: type,
      discountAmount: type === 'amount' ? Number(discountAmount) : 0,
      discountPercent: type === 'percent' ? Number(discountPercent) : 0,
      note: note || '',
      status: 'valid',
      expiresAt: expiresAt ? new Date(expiresAt) : null
    });

    // 折扣券已經存檔成功，推播通知失敗（例如 LINE 當月訊息額度用完）不應該讓整個
    // 請求回報失敗，否則容易誤判沒成功而重複發送，造成同一用戶收到好幾張重複的券
    let notifyError = '';
    try {
      await pushLineMessage(lineUserId, buildCouponFlexMessage(coupon));
    } catch (err) {
      notifyError = err.message;
      console.error('[Coupon] LINE 通知發送失敗（折扣券已建立成功）:', err.message);
    }

    res.json({ ...coupon.toObject(), notifySent: !notifyError, notifyError });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/coupons/:id — 作廢尚未使用的折扣券（軟刪除，保留紀錄）
router.delete('/coupons/:id', async (req, res) => {
  try {
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) return res.status(404).json({ error: 'Coupon not found' });
    if (coupon.status === 'used') return res.status(400).json({ error: '已使用的折扣券無法作廢' });
    coupon.status = 'expired';
    await coupon.save();
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Duration Plans (策略二方案) ──────────────────────────────────────────────
// 後台「特價結束時間」是 <input type="datetime-local">，值是不帶時區的
// 'YYYY-MM-DDTHH:mm'，代表的是管理者瀏覽器當地（台北）的牆上時間。
// 伺服器本身跑在 UTC，若直接 new Date(str) 會被當成 UTC 時間解讀，
// 導致存進資料庫的時間點比管理者實際設定的台北時間晚了 8 小時
// （例如設定「11/14 00:00」結果存成 UTC 11/14 00:00 = 台北 11/14 08:00）。
// 這裡手動用 +8 時區換算成正確的 UTC 時間點再存。
function parseTaipeiDateTimeLocal(str) {
  if (!str) return null;
  const [datePart, timePart] = str.split('T');
  const [y, m, d] = datePart.split('-').map(Number);
  const [hh, mm] = (timePart || '00:00').split(':').map(Number);
  return new Date(Date.UTC(y, m - 1, d, hh, mm) - 8 * 60 * 60 * 1000);
}

router.get('/venues/:venueId/duration-plans', async (req, res) => {
  try {
    const plans = await DurationPlan.find({ venueId: req.params.venueId }).sort({ order: 1, createdAt: 1 }).lean();
    res.json(plans);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/venues/:venueId/duration-plans', async (req, res) => {
  try {
    const { name, durationMinutes, price, order, onSale, salePrice, saleEndAt } = req.body;
    if (!name || durationMinutes === undefined || price === undefined)
      return res.status(400).json({ error: 'name, durationMinutes, price 為必填' });
    const plan = await DurationPlan.create({
      venueId: req.params.venueId, name,
      durationMinutes: +durationMinutes, price: +price,
      order: order ?? 0,
      onSale: !!onSale,
      salePrice: onSale ? +salePrice || 0 : 0,
      saleEndAt: onSale && saleEndAt ? parseTaipeiDateTimeLocal(saleEndAt) : null
    });
    res.json(plan);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.patch('/venues/:venueId/duration-plans/:planId', async (req, res) => {
  try {
    const update = { ...req.body };
    if (Object.prototype.hasOwnProperty.call(update, 'saleEndAt')) {
      update.saleEndAt = update.saleEndAt ? parseTaipeiDateTimeLocal(update.saleEndAt) : null;
    }
    const plan = await DurationPlan.findOneAndUpdate(
      { _id: req.params.planId, venueId: req.params.venueId },
      { $set: update },
      { new: true }
    );
    if (!plan) return res.status(404).json({ error: '找不到方案' });
    res.json(plan);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

router.delete('/venues/:venueId/duration-plans/:planId', async (req, res) => {
  try {
    await DurationPlan.findOneAndDelete({ _id: req.params.planId, venueId: req.params.venueId });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Staff Door Tokens ────────────────────────────────────────────────────────

// GET /api/staff-tokens/permanent?venueId=xxx — 查詢該場地目前使用中的永久 QR（沒有則回傳 null）
router.get('/staff-tokens/permanent', async (req, res) => {
  try {
    const { venueId } = req.query;
    if (!venueId) return res.status(400).json({ error: 'venueId 為必填' });
    const st = await StaffToken.findOne({ venueId, isPermanent: true }).lean();
    res.json(st || null);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/staff-tokens/permanent — 產生／重新產生永久 QR（同場地舊碼會立即失效）
router.post('/staff-tokens/permanent', async (req, res) => {
  try {
    const { venueId, venueName } = req.body;
    if (!venueId) return res.status(400).json({ error: 'venueId 為必填' });
    await StaffToken.deleteMany({ venueId, isPermanent: true });
    const token     = require('crypto').randomUUID();
    const expiresAt = new Date(Date.now() + 50 * 365 * 24 * 60 * 60 * 1000); // 50 年後，等同永久
    const st = await StaffToken.create({
      token, venueId, venueName: venueName || '', isPermanent: true, expiresAt
    });
    res.json(st);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/staff-tokens/permanent/:venueId — 撤銷該場地的永久 QR（不補發新碼）
router.delete('/staff-tokens/permanent/:venueId', async (req, res) => {
  try {
    await StaffToken.deleteMany({ venueId: req.params.venueId, isPermanent: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/staff-tokens  — generate a 5-minute gate-open QR token for staff
router.post('/staff-tokens', async (req, res) => {
  try {
    const { venueId, venueName } = req.body;
    const token     = require('crypto').randomUUID();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await StaffToken.create({ token, venueId: venueId || undefined, venueName: venueName || '', expiresAt });
    res.json({ token, expiresAt });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── Analytics ───────────────────────────────────────────────────────────────
// GET /api/analytics?period=week|month|year[&venueId=...]
router.get('/analytics', async (req, res) => {
  try {
    const { period = 'month', venueId, revenueMode = 'net' } = req.query;
    // net   = 實收營收：totalPrice 扣除折扣券/折扣碼/預購時數折抵的實際折抵金額
    // gross = 總預計營收：以原價 totalPrice 計算，不扣折扣
    const revenueExpr = revenueMode === 'gross'
      ? '$totalPrice'
      : { $subtract: ['$totalPrice', { $ifNull: ['$discountAmount', 0] }] };

    // 折抵來源分欄：依 appliedCouponId / appliedDiscountCode 是否有值判斷來源，
    // 都沒有但 discountAmount > 0 的就是預購時數折抵（pay-with-hours 不會寫入前兩者）
    const couponAmountExpr = { $sum: { $cond: [{ $ifNull: ['$appliedCouponId', false] }, '$discountAmount', 0] } };
    const discountCodeAmountExpr = { $sum: { $cond: [{ $ne: [{ $ifNull: ['$appliedDiscountCode', ''] }, ''] }, '$discountAmount', 0] } };
    const hourCreditAmountExpr = {
      $sum: {
        $cond: [
          { $and: [
            { $eq: [{ $ifNull: ['$appliedCouponId', null] }, null] },
            { $eq: [{ $ifNull: ['$appliedDiscountCode', ''] }, ''] },
            { $gt: [{ $ifNull: ['$discountAmount', 0] }, 0] }
          ]},
          '$discountAmount',
          0
        ]
      }
    };

    const now = new Date();
    const tz  = 'Asia/Taipei';
    let startDate, groupFmt;

    if (period === 'week') {
      startDate = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
      startDate.setHours(0, 0, 0, 0);
      groupFmt  = '%Y-%m-%d';
    } else if (period === 'year') {
      startDate = new Date(now.getFullYear(), 0, 1);
      groupFmt  = '%Y-%m';
    } else {
      // month = current calendar month
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
      groupFmt  = '%Y-%m-%d';
    }

    const baseMatch = {};
    if (venueId) baseMatch.venueId = new (require('mongoose').Types.ObjectId)(venueId);

    // ── Revenue: paid reservations ────────────────────────────────────────────
    const revMatch = { ...baseMatch, paymentStatus: 'paid', paidAt: { $gte: startDate } };

    const [revenueByPeriod, byVenue, visitorsByPeriod, totalPaidCount] = await Promise.all([
      Reservation.aggregate([
        { $match: revMatch },
        { $group: {
          _id: { $dateToString: { format: groupFmt, date: '$paidAt', timezone: tz } },
          revenue: { $sum: revenueExpr },
          count:   { $sum: 1 },
          couponAmount:       couponAmountExpr,
          discountCodeAmount: discountCodeAmountExpr,
          hourCreditAmount:   hourCreditAmountExpr,
          hourCreditMinutes:  { $sum: { $ifNull: ['$hourCreditMinutes', 0] } }
        }},
        { $sort: { _id: 1 } }
      ]),
      Reservation.aggregate([
        { $match: revMatch },
        { $group: {
          _id:     '$venueName',
          revenue: { $sum: revenueExpr },
          count:   { $sum: 1 }
        }},
        { $sort: { revenue: -1 } }
      ]),
      // Visitor count: anyone who actually entered (checked_in or completed)
      Reservation.aggregate([
        { $match: { ...baseMatch, status: { $in: ['checked_in', 'completed'] }, date: { $gte: startDate } } },
        { $group: {
          _id:      { $dateToString: { format: groupFmt, date: '$date', timezone: tz } },
          visitors: { $sum: 1 }
        }},
        { $sort: { _id: 1 } }
      ]),
      Reservation.countDocuments(revMatch)
    ]);

    // Merge by period key
    const periodMap = {};
    for (const r of revenueByPeriod)  periodMap[r._id] = {
      period: r._id, revenue: r.revenue, paidCount: r.count, visitors: 0,
      couponAmount: r.couponAmount, discountCodeAmount: r.discountCodeAmount,
      hourCreditAmount: r.hourCreditAmount, hourCreditMinutes: r.hourCreditMinutes
    };
    for (const v of visitorsByPeriod) {
      if (periodMap[v._id]) periodMap[v._id].visitors = v.visitors;
      else periodMap[v._id] = { period: v._id, revenue: 0, paidCount: 0, visitors: v.visitors, couponAmount: 0, discountCodeAmount: 0, hourCreditAmount: 0, hourCreditMinutes: 0 };
    }

    const rows = Object.values(periodMap).sort((a, b) => a.period.localeCompare(b.period));
    const totalRevenue  = revenueByPeriod.reduce((s, r) => s + r.revenue, 0);
    const totalVisitors = visitorsByPeriod.reduce((s, v) => s + v.visitors, 0);

    res.json({
      period,
      revenueMode,
      summary: {
        totalRevenue,
        totalVisitors,
        totalPaidCount,
        avgRevenuePerVisitor: totalVisitors > 0 ? Math.round(totalRevenue / totalVisitors) : 0
      },
      rows,
      byVenue: byVenue.map(v => ({ venueName: v._id || '—', revenue: v.revenue, count: v.count }))
    });
  } catch (err) {
    console.error('[Analytics]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── Hour Packages ────────────────────────────────────────────────────────────
const HourPackage = require('../models/HourPackage');

router.get('/hour-packages', async (req, res) => {
  try {
    const pkgs = await HourPackage.find().sort({ order: 1, createdAt: 1 });
    res.json(pkgs);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/hour-packages', async (req, res) => {
  try {
    const { name, hours, price, validDays, isActive, order } = req.body;
    const pkg = await HourPackage.create({ name, hours, price, validDays, isActive, order: order || 0 });
    res.json(pkg);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.patch('/hour-packages/:id', async (req, res) => {
  try {
    const pkg = await HourPackage.findByIdAndUpdate(req.params.id, req.body, { new: true });
    res.json(pkg);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.delete('/hour-packages/:id', async (req, res) => {
  try {
    await HourPackage.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/hour-purchases/summary — 確定付款成功的顧客，購買人數與目前剩餘時數
const HourPurchase = require('../models/HourPurchase');

router.get('/hour-purchases/summary', async (req, res) => {
  try {
    const now = new Date();

    const [everPaidByUser, activeByUser, totalPaidPurchases] = await Promise.all([
      // 曾經付款成功過的購買紀錄（不論是否已過期），用來算「總共有幾個人購買過」
      HourPurchase.aggregate([
        { $match: { paymentStatus: 'paid' } },
        { $group: {
          _id: '$lineUserId',
          purchaseCount:   { $sum: 1 },
          totalMinutesEver: { $sum: '$totalMinutes' },
          totalSpent:       { $sum: '$totalPrice' }
        }}
      ]),
      // 尚未過期的付款紀錄，用來算「目前實際可用的剩餘時數」
      HourPurchase.aggregate([
        { $match: { paymentStatus: 'paid', expiresAt: { $gt: now } } },
        { $group: {
          _id: '$lineUserId',
          remainingMinutes: { $sum: { $subtract: ['$totalMinutes', '$usedMinutes'] } },
          nearestExpiry:    { $min: '$expiresAt' }
        }}
      ]),
      HourPurchase.countDocuments({ paymentStatus: 'paid' })
    ]);

    const activeMap = {};
    for (const a of activeByUser) activeMap[a._id] = a;

    // 顯示名稱沿用既有慣例：從 Message 紀錄抓該用戶最新一筆的 displayName
    const lineUserIds = everPaidByUser.map(u => u._id);
    const latestMsgs = await Message.aggregate([
      { $match: { lineUserId: { $in: lineUserIds }, displayName: { $exists: true, $ne: '' } } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$lineUserId', displayName: { $first: '$displayName' } } }
    ]);
    const nameMap = {};
    for (const m of latestMsgs) nameMap[m._id] = m.displayName;

    const rows = everPaidByUser.map(u => {
      const active = activeMap[u._id];
      return {
        lineUserId:        u._id,
        displayName:       nameMap[u._id] || '',
        purchaseCount:     u.purchaseCount,
        totalMinutesEver:  u.totalMinutesEver,
        totalSpent:        u.totalSpent,
        remainingMinutes:  active ? Math.max(0, active.remainingMinutes) : 0,
        nearestExpiry:     active ? active.nearestExpiry : null
      };
    }).sort((a, b) => b.remainingMinutes - a.remainingMinutes);

    const totalRemainingMinutes = rows.reduce((s, r) => s + r.remainingMinutes, 0);

    res.json({
      summary: {
        purchaserCount: everPaidByUser.length, // 總共有幾個人購買成功過
        totalPaidPurchases,                    // 總購買筆數（同一人可能買多次）
        totalRemainingMinutes                  // 目前所有人加總的可用剩餘時數
      },
      rows
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/hour-purchases?lineUserId=xxx — 列出該用戶已付款成功的每一筆購買紀錄
// （summary 是跨多筆加總顯示，這裡是給後台點進去管理單筆用的明細）
router.get('/hour-purchases', async (req, res) => {
  try {
    const { lineUserId } = req.query;
    if (!lineUserId) return res.status(400).json({ error: 'lineUserId 為必填' });
    const items = await HourPurchase.find({ lineUserId, paymentStatus: 'paid' })
      .sort({ purchasedAt: -1 }).lean();
    res.json(items);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/hour-purchases/:id — 後台手動調整單筆購買紀錄的到期時間（方便客服彈性處理）
router.patch('/hour-purchases/:id', async (req, res) => {
  try {
    const { expiresAt } = req.body;
    if (expiresAt === undefined) return res.status(400).json({ error: 'expiresAt 為必填' });
    const item = await HourPurchase.findByIdAndUpdate(
      req.params.id,
      { $set: { expiresAt: expiresAt ? new Date(expiresAt) : null } },
      { new: true }
    );
    if (!item) return res.status(404).json({ error: '找不到此筆購買紀錄' });
    res.json(item);
  } catch (err) { res.status(400).json({ error: err.message }); }
});

// DELETE /api/hour-purchases/:id — 刪除某筆購買紀錄（整筆移除，等同把這筆時數收回）
router.delete('/hour-purchases/:id', async (req, res) => {
  try {
    const item = await HourPurchase.findByIdAndDelete(req.params.id);
    if (!item) return res.status(404).json({ error: '找不到此筆購買紀錄' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Discount Codes（公開折扣碼，結帳時用戶自行輸入） ───────────────────────────
const DiscountCode = require('../models/DiscountCode');

router.get('/discount-codes', async (req, res) => {
  try {
    const codes = await DiscountCode.find().sort({ createdAt: -1 });
    res.json(codes);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/discount-codes', async (req, res) => {
  try {
    const { code, discountType, discountAmount, discountPercent, maxUses, startAt, endAt, isActive, note } = req.body;
    if (!code || !code.trim()) return res.status(400).json({ error: '請輸入折扣碼' });

    const type = discountType === 'percent' ? 'percent' : 'amount';
    if (type === 'amount' && !(Number(discountAmount) > 0)) {
      return res.status(400).json({ error: '折抵金額需大於 0' });
    }
    if (type === 'percent' && !(Number(discountPercent) > 0 && Number(discountPercent) < 100)) {
      return res.status(400).json({ error: '折扣百分比需介於 1～99' });
    }

    const dc = await DiscountCode.create({
      code: code.trim(),
      discountType: type,
      discountAmount: type === 'amount' ? Number(discountAmount) : 0,
      discountPercent: type === 'percent' ? Number(discountPercent) : 0,
      maxUses: Number(maxUses) || 0,
      startAt: startAt ? new Date(startAt) : null,
      endAt: endAt ? new Date(endAt) : null,
      isActive: isActive !== false,
      note: note || ''
    });
    res.json(dc);
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: '此折扣碼已存在' });
    res.status(500).json({ error: err.message });
  }
});

router.patch('/discount-codes/:id', async (req, res) => {
  try {
    const body = { ...req.body };
    if (body.code) body.code = body.code.trim();
    if ('startAt' in body) body.startAt = body.startAt ? new Date(body.startAt) : null;
    if ('endAt' in body) body.endAt = body.endAt ? new Date(body.endAt) : null;
    const dc = await DiscountCode.findByIdAndUpdate(req.params.id, body, { new: true });
    if (!dc) return res.status(404).json({ error: 'Not found' });
    res.json(dc);
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: '此折扣碼已存在' });
    res.status(500).json({ error: err.message });
  }
});

router.delete('/discount-codes/:id', async (req, res) => {
  try {
    await DiscountCode.findByIdAndDelete(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

module.exports = router;
