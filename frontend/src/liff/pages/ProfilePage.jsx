import React, { useState, useEffect, useRef } from 'react';
import QRCode from 'qrcode';
import { fetchMyReservations as _fetchMyReservations, cancelReservation, fetchReservationQr, checkoutReservation, initiatePayment, submitPaymentForm, fetchMyCoupons, fetchShortSessionPrice, fetchMyHourPurchases, payWithHours, fetchMyProfile, updateMyProfile, validateDiscountCode } from '../api';
import TasksTab from './TasksTab';

const STATUS_MAP = {
  confirmed:       { label: '已確認',    color: '#1976d2', bg: '#e3f2fd' },
  checked_in:      { label: '進場中',    color: '#2e7d32', bg: '#e8f5e9' },
  completed:       { label: '已完成',    color: '#555',    bg: '#f5f5f5' },
  cancelled:       { label: '已取消',    color: '#c62828', bg: '#ffebee' },
  unpaid_exit:     { label: '未付款離場', color: '#e65100', bg: '#fff3e0' },
  unpaid_checkout: { label: '未成功結帳', color: '#c62828', bg: '#ffebee' }
};

function getStatusInfo(status, unpaidExit, paymentStatus) {
  if (status === 'completed' && unpaidExit && paymentStatus !== 'paid') return STATUS_MAP.unpaid_checkout;
  if (status === 'completed') return STATUS_MAP.completed;
  return STATUS_MAP[status] || STATUS_MAP.confirmed;
}

// 折扣券可能是固定金額或百分比折扣，統一算出實際折抵的金額（與後端 /reservations/:id/payment 的算法一致）
function couponDiscountValue(coupon, totalPrice) {
  if (!coupon) return 0;
  return coupon.discountType === 'percent'
    ? totalPrice - Math.round(totalPrice * (1 - coupon.discountPercent / 100))
    : coupon.discountAmount;
}
function couponLabel(coupon) {
  return coupon.discountType === 'percent' ? `${coupon.discountPercent}% 折扣` : `折抵 $${coupon.discountAmount}`;
}

const SLOT_LABELS = { morning: '早上', afternoon: '下午', evening: '晚上' };

function fmt(dateStr) {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleString('zh-TW', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'
  });
}

function fmtDate(dateStr) {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleDateString('zh-TW', {
    year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short'
  });
}

function InfoRow({ label, value }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px', fontSize: '14px' }}>
      <span style={{ color: '#888' }}>{label}</span>
      <span style={{ color: '#222', fontWeight: '500', maxWidth: '65%', textAlign: 'right', wordBreak: 'break-all' }}>{value}</span>
    </div>
  );
}

// ── Generic confirm modal (no native confirm — avoids URL in title bar) ──────
function ConfirmModal({ message, onConfirm, onCancel }) {
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
      <div style={{ background: '#fff', borderRadius: '16px', padding: '28px 24px', maxWidth: '320px', width: '100%', textAlign: 'center' }}>
        <p style={{ fontSize: '15px', color: '#222', marginBottom: '24px', lineHeight: '1.6', whiteSpace: 'pre-line' }}>{message}</p>
        <div style={{ display: 'flex', gap: '12px' }}>
          <button onClick={onCancel} style={{ flex: 1, padding: '12px', border: '1px solid #ddd', borderRadius: '10px', background: '#fff', fontSize: '15px', cursor: 'pointer', color: '#444' }}>取消</button>
          <button onClick={onConfirm} style={{ flex: 1, padding: '12px', border: 'none', borderRadius: '10px', background: '#111', color: '#fff', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }}>確定</button>
        </div>
      </div>
    </div>
  );
}

// ── First-time payment email prompt — saved to profile, auto-filled into NewebPay afterwards ──
function EmailPromptModal({ onConfirm, onCancel, saving, error }) {
  const [value, setValue] = useState('');
  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
      <div style={{ background: '#fff', borderRadius: '16px', padding: '28px 24px', maxWidth: '320px', width: '100%' }}>
        <p style={{ fontSize: '15px', color: '#222', marginBottom: '6px', lineHeight: '1.6', fontWeight: '700' }}>請留下付款信箱</p>
        <p style={{ fontSize: '13px', color: '#888', marginBottom: '16px', lineHeight: '1.6' }}>
          第一次付款需要填寫，之後系統會自動記住，付款時不用再輸入。
        </p>
        <input
          type="email" value={value} onChange={e => setValue(e.target.value)}
          placeholder="your@email.com" autoFocus
          style={{ width: '100%', boxSizing: 'border-box', padding: '12px', borderRadius: '10px', border: '1.5px solid #ddd', fontSize: '15px', marginBottom: '8px' }}
        />
        {error && <div style={{ color: '#e53935', fontSize: '12px', marginBottom: '8px' }}>{error}</div>}
        <div style={{ display: 'flex', gap: '12px', marginTop: '8px' }}>
          <button onClick={onCancel} style={{ flex: 1, padding: '12px', border: '1px solid #ddd', borderRadius: '10px', background: '#fff', fontSize: '15px', cursor: 'pointer', color: '#444' }}>取消</button>
          <button onClick={() => onConfirm(value)} disabled={saving} style={{ flex: 1, padding: '12px', border: 'none', borderRadius: '10px', background: '#111', color: '#fff', fontSize: '15px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer' }}>
            {saving ? '儲存中...' : '確定並繼續'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Booking detail view (shared between tabs, readOnly hides action buttons) ───
function DetailView({ r, onBack, onCancelled, onCompleted, readOnly }) {
  const [cancelling, setCancelling]     = useState(false);
  const [checkingOut, setCheckingOut]   = useState(false);
  const [paying, setPaying]             = useState(false);
  const [qrImg, setQrImg]               = useState('');
  const [qrLoading, setQrLoading]       = useState(false);
  const [qrValidUntil, setQrValidUntil] = useState(null);
  const [localStatus, setLocalStatus]   = useState(r.status);
  const [localPayStatus, setLocalPayStatus] = useState(r.paymentStatus || 'unpaid');
  const [coupons, setCoupons]                   = useState([]);
  const [selectedCoupon, setSelectedCoupon]     = useState(null);
  const [codeInput, setCodeInput]               = useState('');
  const [appliedCode, setAppliedCode]           = useState(null); // { code, discountAmount, effectivePrice }
  const [codeError, setCodeError]               = useState('');
  const [applyingCode, setApplyingCode]         = useState(false);
  const [shortQuote, setShortQuote]             = useState(null);
  const [shortQuoteLoading, setShortQuoteLoading] = useState(false);
  const [showShortConfirm, setShowShortConfirm] = useState(false);
  const [confirmModal, setConfirmModal] = useState(null); // { message, onConfirm }
  const [hourBalance, setHourBalance]   = useState(null);
  const [showHourConfirm, setShowHourConfirm] = useState(false);
  const [deducting, setDeducting]       = useState(false);
  const [myEmail, setMyEmail]           = useState(null); // null = 尚未載入
  const [showEmailPrompt, setShowEmailPrompt] = useState(false);
  const [savingEmail, setSavingEmail]   = useState(false);
  const [emailError, setEmailError]     = useState('');
  const paySkipConfirmRef = useRef(false); // 記住被 email 提示打斷前，原本是否已跳過確認視窗（計時入場流程會先自己跳一次確認）
  const [showMethodPicker, setShowMethodPicker] = useState(false);
  const [methodPickerMode, setMethodPickerMode] = useState('normal'); // 'normal' | 'short'（計時入場已自己跳過一次確認）
  const payMethodRef = useRef('newebpay'); // 'newebpay' | 'linepay'

  const isShortSession = r.mode === 'walkin_short';
  const isStrategy2    = (r.strategy ?? 1) === 2;
  const isUnpaidCheckout = localStatus === 'completed' && r.unpaidExit && localPayStatus !== 'paid';
  // Strategy 2: QR only available from expectedCheckIn (startTime - 15min); checked_in always OK
  const s2EntryOpen = !isStrategy2 || localStatus === 'checked_in' ||
    (r.expectedCheckIn && Date.now() >= new Date(r.expectedCheckIn).getTime());
  const s2TooEarly  = isStrategy2 && localStatus === 'confirmed' && !s2EntryOpen;
  const canQr = !readOnly && (localStatus === 'confirmed' || localStatus === 'checked_in') && !s2TooEarly;
  const isPaidPendingExit = localStatus === 'checked_in' && localPayStatus === 'paid' && !!r.paidAt;

  const [countdown, setCountdown] = useState('');
  useEffect(() => {
    if (!isPaidPendingExit) { setCountdown(''); return; }
    function tick() {
      const remaining = Math.max(0, new Date(r.paidAt).getTime() + 10 * 60 * 1000 - Date.now());
      const m = Math.floor(remaining / 60000);
      const s = Math.floor((remaining % 60000) / 1000);
      setCountdown(`${m} 分 ${String(s).padStart(2, '0')} 秒`);
    }
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [isPaidPendingExit, r.paidAt]);
  const needsPayment = !readOnly && (
    ((localStatus === 'checked_in' || isUnpaidCheckout) && r.totalPrice > 0 && localPayStatus !== 'paid') ||
    (isShortSession && localStatus === 'checked_in' && localPayStatus !== 'paid')
  );

  useEffect(() => {
    if (needsPayment) {
      fetchMyCoupons().then(data => setCoupons(Array.isArray(data) ? data : [])).catch(() => {});
      fetchMyProfile().then(data => setMyEmail(data.email || '')).catch(() => setMyEmail(''));
    }
  }, [needsPayment]);

  const effectivePrice = selectedCoupon
    ? Math.max(0, r.totalPrice - couponDiscountValue(selectedCoupon, r.totalPrice))
    : appliedCode
    ? appliedCode.effectivePrice
    : r.totalPrice;

  async function handleApplyCode() {
    if (!codeInput.trim()) return;
    setApplyingCode(true);
    setCodeError('');
    try {
      const data = await validateDiscountCode(r._id, codeInput.trim());
      setAppliedCode(data);
      setSelectedCoupon(null);
    } catch (e) {
      setAppliedCode(null);
      setCodeError(e.message);
    } finally {
      setApplyingCode(false);
    }
  }

  function clearAppliedCode() {
    setAppliedCode(null);
    setCodeInput('');
    setCodeError('');
  }

  async function handleShowQr() {
    setQrLoading(true);
    try {
      const data = await fetchReservationQr(r._id);
      setQrValidUntil(data.validUntil);
      const img = await QRCode.toDataURL(data.qrToken, { width: 220, margin: 2 });
      setQrImg(img);
    } catch (e) { alert(e.message); }
    finally { setQrLoading(false); }
  }

  function handleCancel() {
    setConfirmModal({
      message: '確定要取消此預約嗎？',
      onConfirm: async () => {
        setConfirmModal(null);
        setCancelling(true);
        try {
          await cancelReservation(r._id);
          setLocalStatus('cancelled');
          onCancelled?.(r._id);
        } catch (e) { alert(e.message); }
        finally { setCancelling(false); }
      }
    });
  }

  function handleCheckout() {
    if (needsPayment) { alert('請先完成付款才能出場'); return; }
    setConfirmModal({
      message: '確認完成使用並出場？\n出場後此時段容量將自動釋放。',
      onConfirm: async () => {
        setConfirmModal(null);
        setCheckingOut(true);
        try {
          await checkoutReservation(r._id);
          setLocalStatus('completed');
          onCompleted?.(r._id);
        } catch (e) { alert(e.message); }
        finally { setCheckingOut(false); }
      }
    });
  }

  function openMethodPicker(mode) {
    setMethodPickerMode(mode);
    setShowMethodPicker(true);
  }

  function choosePayMethod(method) {
    payMethodRef.current = method;
    setShowMethodPicker(false);
    if (methodPickerMode === 'short') {
      handlePay(true);
      return;
    }
    const methodLabel = method === 'linepay' ? 'LINE Pay' : '藍新金流';
    const payLabel = selectedCoupon
      ? `使用折扣券折抵 $${couponDiscountValue(selectedCoupon, r.totalPrice)}，實付 $${effectivePrice}，確認前往付款？`
      : appliedCode
      ? `使用折扣碼折抵 $${appliedCode.discountAmount}，實付 $${effectivePrice}，確認前往付款？`
      : `確認前往付款？\n將跳轉至${methodLabel}付款頁面。`;
    setConfirmModal({
      message: payLabel,
      onConfirm: () => { setConfirmModal(null); handlePay(true); }
    });
  }

  async function handlePay(skipConfirm = false) {
    if (!myEmail) { paySkipConfirmRef.current = skipConfirm; setShowEmailPrompt(true); return; }
    if (!skipConfirm) {
      openMethodPicker('normal');
      return;
    }
    setPaying(true);
    try {
      const data = await initiatePayment(r._id, selectedCoupon?._id, appliedCode?.code, payMethodRef.current);
      if (data.skip) {
        setLocalStatus('completed');
        setLocalPayStatus('paid');
        onCompleted?.(r._id, { unpaidExit: false });
        return;
      }
      if (data.redirectUrl) {
        window.location.href = data.redirectUrl;
        return;
      }
      const { form: { action, fields } } = data;
      submitPaymentForm(action, fields);
    } catch (e) {
      alert(e.message);
      setPaying(false);
    }
  }

  async function saveEmailAndContinue(value) {
    const trimmed = value.trim();
    if (!trimmed) { setEmailError('請輸入 Email'); return; }
    setSavingEmail(true);
    setEmailError('');
    try {
      await updateMyProfile(trimmed);
      setMyEmail(trimmed);
      setShowEmailPrompt(false);
      handlePay(paySkipConfirmRef.current);
    } catch (e) {
      setEmailError('儲存失敗，請重開此預約系統頁面再試一次');
    } finally {
      setSavingEmail(false);
    }
  }

  async function openHourDeduction() {
    if (r.strategy === 2 && r.durationMinutes === 0) {
      alert('整天方案用時數折抵不划算，請直接結帳即可，謝謝');
      return;
    }
    try {
      const raw = await fetchMyHourPurchases();
      const purchases = Array.isArray(raw) ? raw : [];
      const total = purchases.reduce((s, p) => s + (p.totalMinutes - p.usedMinutes), 0);
      setHourBalance(total);
      setShowHourConfirm(true);
    } catch (e) {
      alert('無法取得時數餘額：' + e.message);
    }
  }

  async function handlePayWithHours() {
    setShowHourConfirm(false);
    setDeducting(true);
    try {
      await payWithHours(r._id);
      setLocalStatus('completed');
      setLocalPayStatus('paid');
      onCompleted?.(r._id, { unpaidExit: false });
    } catch (e) {
      alert(e.message);
    } finally {
      setDeducting(false);
    }
  }

  const st = getStatusInfo(localStatus, r.unpaidExit, localPayStatus);
  const slotsStr = (r.slots || []).map(s => SLOT_LABELS[s] || s).join(' + ');

  async function handleShortSessionCheckout() {
    setShortQuoteLoading(true);
    try {
      const q = await fetchShortSessionPrice(r._id);
      setShortQuote(q);
      setShowShortConfirm(true);
    } catch (e) {
      alert(e.message);
    } finally {
      setShortQuoteLoading(false);
    }
  }

  function payBtnLabel() {
    if (paying) return '跳轉付款中...';
    if (isShortSession) return shortQuoteLoading ? '計算中...' : '結帳出場（確認費用）';
    const actionText = isUnpaidCheckout ? '補付款' : '付款並出場';
    if (selectedCoupon) {
      return effectivePrice === 0
        ? `折扣券全額折抵（原 $${r.totalPrice}）`
        : `${actionText}（$${r.totalPrice} - $${couponDiscountValue(selectedCoupon, r.totalPrice)} = $${effectivePrice}）`;
    }
    if (appliedCode) {
      return effectivePrice === 0
        ? `折扣碼全額折抵（原 $${r.totalPrice}）`
        : `${actionText}（$${r.totalPrice} - $${appliedCode.discountAmount} = $${effectivePrice}）`;
    }
    return `${actionText}（$${r.totalPrice}）`;
  }

  return (
    <div style={{ flex: 1, overflowY: 'auto', padding: '12px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '16px' }}>
        <button type="button" onClick={onBack}
          style={{ background: 'none', border: '1px solid #ddd', borderRadius: '8px', padding: '6px 12px', cursor: 'pointer', fontSize: '14px', color: '#444' }}>
          ← 返回
        </button>
        <div style={{ fontWeight: '700', fontSize: '16px' }}>預約詳情</div>
      </div>

      <div style={{ background: '#fff', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 6px rgba(0,0,0,0.08)', marginBottom: '16px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
          <div style={{ fontWeight: '700', fontSize: '16px' }}>{r.venueName}</div>
          <span style={{ background: st.bg, color: st.color, padding: '4px 12px', borderRadius: '20px', fontSize: '12px', fontWeight: '600' }}>
            {st.label}
          </span>
        </div>
        <InfoRow label="日期"     value={fmtDate(r.date)} />
        <InfoRow label="時段"     value={slotsStr || '—'} />
        {r.planName && <InfoRow label="方案" value={r.planName} />}
        {r.totalPrice > 0 && <InfoRow label="費用" value={`$${r.totalPrice}`} />}
        <InfoRow label="預計入場" value={fmt(r.expectedCheckIn)} />
        <InfoRow label="預計離場" value={fmt(r.expectedCheckOut)} />
        {r.note && <InfoRow label="備注"  value={r.note} />}
      </div>

      {/* Unpaid checkout notice */}
      {r.unpaidExit && localPayStatus !== 'paid' && (
        <div style={{ background: '#ffebee', borderRadius: '10px', padding: '14px 16px', marginBottom: '12px', border: '1px solid #ef9a9a', lineHeight: '1.6' }}>
          <div style={{ color: '#c62828', fontWeight: '700', fontSize: '14px', marginBottom: '4px' }}>未成功結帳</div>
          <div style={{ color: '#b71c1c', fontSize: '13px' }}>此時段未完成付款。請點下方「補付款」完成結帳，否則將無法進行新預約。</div>
        </div>
      )}

      {/* Post-payment exit countdown banner */}
      {isPaidPendingExit && (
        <div style={{ background: '#e8f5e9', border: '1px solid #a5d6a7', borderRadius: '12px', padding: '14px 16px', textAlign: 'center', marginBottom: '12px' }}>
          <div style={{ fontWeight: '700', fontSize: '15px', color: '#2e7d32', marginBottom: '4px' }}>✅ 結帳完成，可以直接離場</div>
          <div style={{ fontSize: '13px', color: '#388e3c', lineHeight: '1.6' }}>
            出場不需要再掃 QR，請慢慢收拾後離場。<br />
            <span style={{ fontWeight: '600' }}>{countdown}</span> 後自動歸檔為「已完成」
          </div>
        </div>
      )}

      {/* QR section */}
      {localStatus === 'cancelled' ? (
        <div style={{ background: '#ffebee', borderRadius: '10px', padding: '16px', textAlign: 'center', color: '#c62828', fontSize: '14px' }}>
          此預約已取消，無法顯示 QR Code
        </div>
      ) : s2TooEarly ? (
        <div style={{ background: '#fff8e1', borderRadius: '10px', padding: '16px', textAlign: 'center' }}>
          <div style={{ fontSize: '15px', fontWeight: '700', color: '#5d4037', marginBottom: '6px' }}>尚未到入場時間</div>
          <div style={{ fontSize: '13px', color: '#795548', lineHeight: '1.6' }}>
            入場 QR 開放時間：<br />
            <span style={{ fontWeight: '600', color: '#444' }}>
              {new Date(r.expectedCheckIn).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}
            </span>
            <span style={{ color: '#999', marginLeft: '6px', fontSize: '12px' }}>（預約時間前 15 分鐘）</span>
          </div>
        </div>
      ) : canQr ? (
        <div style={{ background: '#fff', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 6px rgba(0,0,0,0.08)', textAlign: 'center' }}>
          {qrImg ? (
            <>
              <div style={{ fontSize: '12px', fontWeight: '600', color: '#555', marginBottom: '8px' }}>
                {isShortSession ? '入場票・請出示給工作人員' : '入場 QR Code'}
              </div>
              <img src={qrImg} alt="QR Code" style={{ width: '220px', height: '220px' }} />
              {isShortSession ? (
                <div style={{ fontSize: '12px', color: '#888', marginTop: '8px' }}>計時進行中，此票券全場有效</div>
              ) : qrValidUntil && r.expectedCheckIn ? (
                <div style={{ fontSize: '12px', color: '#888', marginTop: '8px', lineHeight: '1.6' }}>
                  入場有效時間<br />
                  <span style={{ color: '#444', fontWeight: '600' }}>
                    {new Date(new Date(r.expectedCheckIn).getTime() - 10 * 60 * 1000).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}
                    {' ～ '}
                    {new Date(qrValidUntil).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
              ) : null}
            </>
          ) : (
            <button type="button" onClick={handleShowQr} disabled={qrLoading}
              style={{ background: 'var(--brand-color)', color: 'var(--brand-text)', border: 'none', borderRadius: '10px', padding: '12px 28px', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }}>
              {qrLoading ? '產生中...'
                : isShortSession ? '顯示入場票'
                : localStatus === 'checked_in' ? '顯示 QR（離場 / 再入場）'
                : '顯示入場 QR'}
            </button>
          )}
        </div>
      ) : null}

      {/* Coupon selection — shown when payment is needed */}
      {needsPayment && coupons.length > 0 && (
        <div style={{ background: '#fff', borderRadius: '12px', padding: '14px 16px', boxShadow: '0 1px 6px rgba(0,0,0,0.08)', marginTop: '16px' }}>
          <div style={{ fontSize: '14px', fontWeight: '700', color: '#333', marginBottom: '10px' }}>選擇折扣券（可選）</div>
          {coupons.map(c => (
            <label key={c._id} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 0', borderBottom: '1px solid #f5f5f5', cursor: 'pointer' }}>
              <input
                type="radio"
                name="coupon"
                checked={selectedCoupon?._id === c._id}
                onChange={() => { setSelectedCoupon(c); clearAppliedCode(); }}
                style={{ accentColor: '#1976d2', width: '16px', height: '16px' }}
              />
              <div>
                <div style={{ fontSize: '13px', fontWeight: '600', color: '#222' }}>{c.taskTitle || '讀享招待'}</div>
                <div style={{ fontSize: '12px', color: '#1976d2', fontWeight: '700' }}>{couponLabel(c)}</div>
              </div>
            </label>
          ))}
          {selectedCoupon && (
            <button type="button" onClick={() => setSelectedCoupon(null)}
              style={{ marginTop: '8px', fontSize: '12px', color: '#888', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
              取消選擇
            </button>
          )}
        </div>
      )}

      {/* Discount code input — shown when payment is needed */}
      {needsPayment && (
        <div style={{ background: '#fff', borderRadius: '12px', padding: '14px 16px', boxShadow: '0 1px 6px rgba(0,0,0,0.08)', marginTop: '12px' }}>
          <div style={{ fontSize: '14px', fontWeight: '700', color: '#333', marginBottom: '10px' }}>輸入折扣碼（可選）</div>
          {appliedCode ? (
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <div style={{ fontSize: '13px', fontWeight: '600', color: '#222' }}>{appliedCode.code}</div>
                <div style={{ fontSize: '12px', color: '#1976d2', fontWeight: '700' }}>折抵 ${appliedCode.discountAmount}</div>
              </div>
              <button type="button" onClick={clearAppliedCode}
                style={{ fontSize: '12px', color: '#888', background: 'none', border: 'none', cursor: 'pointer', padding: 0 }}>
                取消
              </button>
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  value={codeInput}
                  onChange={e => { setCodeInput(e.target.value); setCodeError(''); }}
                  disabled={!!selectedCoupon}
                  placeholder={selectedCoupon ? '已選擇折扣券，不可同時使用' : '輸入折扣碼'}
                  style={{ flex: 1, padding: '10px 12px', border: '1.5px solid #ddd', borderRadius: '8px', fontSize: '14px', boxSizing: 'border-box' }}
                />
                <button type="button" onClick={handleApplyCode} disabled={applyingCode || !codeInput.trim() || !!selectedCoupon}
                  style={{ padding: '10px 18px', border: 'none', borderRadius: '8px', background: '#111', color: '#fff', fontSize: '14px', fontWeight: '600', cursor: 'pointer', opacity: (applyingCode || !codeInput.trim() || !!selectedCoupon) ? 0.5 : 1 }}>
                  {applyingCode ? '驗證中...' : '套用'}
                </button>
              </div>
              {codeError && <div style={{ color: '#c62828', fontSize: '12px', marginTop: '8px' }}>{codeError}</div>}
            </>
          )}
        </div>
      )}

      {/* Short-session: 計時中 badge */}
      {isShortSession && localStatus === 'checked_in' && (
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#e3f2fd', color: '#1565c0', borderRadius: '20px', padding: '5px 12px', fontSize: '13px', fontWeight: '600', marginTop: '12px' }}>
          ⏱ 計時中｜入場：{fmt(r.expectedCheckIn)}
        </div>
      )}

      {/* Payment button — shown when checked_in + has charge + not yet paid */}
      {needsPayment && (
        <>
          <button type="button"
            onClick={() => (isShortSession ? handleShortSessionCheckout() : handlePay())}
            disabled={paying || shortQuoteLoading || deducting}
            style={{ width: '100%', marginTop: '16px', padding: '14px', border: 'none', borderRadius: '10px', background: (paying || shortQuoteLoading || deducting) ? '#ccc' : '#e65100', color: '#fff', fontSize: '14px', fontWeight: '700', cursor: (paying || shortQuoteLoading || deducting) ? 'not-allowed' : 'pointer', lineHeight: '1.4' }}>
            {payBtnLabel()}
          </button>
          {!isShortSession && (
            <button type="button" onClick={openHourDeduction} disabled={paying || deducting}
              style={{ width: '100%', marginTop: '10px', padding: '13px', border: '1.5px solid #7B61FF', borderRadius: '10px', background: '#fff', fontSize: '14px', fontWeight: '600', color: '#7B61FF', cursor: (paying || deducting) ? 'not-allowed' : 'pointer' }}>
              {deducting ? '折抵中...' : '使用預購時數折抵'}
            </button>
          )}
        </>
      )}

      {/* Hour deduction confirm modal */}
      {showHourConfirm && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 600, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px' }}>
          <div style={{ background: '#fff', borderRadius: '16px', padding: '24px 20px', width: '100%', maxWidth: '320px' }}>
            <div style={{ fontWeight: '700', fontSize: '16px', marginBottom: '12px' }}>使用預購時數折抵</div>
            <div style={{ fontSize: '14px', color: '#555', lineHeight: 1.6, marginBottom: '16px' }}>
              <div>費用：<strong>${r.totalPrice}</strong></div>
              <div>時數餘額：<strong>{hourBalance != null ? `${Math.floor(hourBalance / 60)} 小時 ${hourBalance % 60} 分鐘（${hourBalance} 分鐘）` : '...'}</strong></div>
              <div style={{ marginTop: '8px', color: '#888', fontSize: '13px' }}>折抵後此預約將自動標記為已完成，無需另外付款。</div>
            </div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setShowHourConfirm(false)} style={{ flex: 1, padding: '12px', borderRadius: '10px', border: '1px solid #ddd', background: '#fff', fontSize: '14px', cursor: 'pointer', color: '#555' }}>
                取消
              </button>
              <button onClick={handlePayWithHours} style={{ flex: 1, padding: '12px', borderRadius: '10px', border: 'none', background: '#7B61FF', color: '#fff', fontSize: '14px', fontWeight: '700', cursor: 'pointer' }}>
                確認折抵
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Short-session checkout confirmation modal */}
      {showShortConfirm && shortQuote && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
          <div style={{ background: '#fff', borderRadius: '16px', padding: '24px', width: '320px', maxWidth: '100%' }}>
            <div style={{ fontSize: '16px', fontWeight: '700', marginBottom: '16px', textAlign: 'center' }}>計時結帳確認</div>
            <div style={{ background: '#f8f8f8', borderRadius: '10px', padding: '14px', marginBottom: '16px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '14px' }}>
                <span style={{ color: '#888' }}>已使用時間</span>
                <span>{Math.floor((shortQuote.actualMinutes || 0) / 60)}時{(shortQuote.actualMinutes || 0) % 60}分</span>
              </div>
              {shortQuote.billedHours && (
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '14px' }}>
                  <span style={{ color: '#888' }}>計費時數</span>
                  <span>{shortQuote.billedHours} 小時</span>
                </div>
              )}
              {shortQuote.isOverThreeHours && (
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '14px' }}>
                  <span style={{ color: '#888' }}>計費方式</span>
                  <span style={{ color: '#7b1fa2' }}>固定方案最低組合</span>
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '18px', fontWeight: '800', marginTop: '8px', borderTop: '1px solid #eee', paddingTop: '10px' }}>
                <span>應付金額</span>
                <span style={{ color: '#e65100' }}>${shortQuote.price}</span>
              </div>
            </div>
            <div style={{ fontSize: '12px', color: '#999', marginBottom: '16px', textAlign: 'center' }}>實際費用將在付款時以當下計算為準</div>
            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setShowShortConfirm(false)} style={{ flex: 1, padding: '12px', borderRadius: '10px', border: '1px solid #ddd', background: '#fff', fontSize: '14px', cursor: 'pointer', color: '#333' }}>取消</button>
              <button onClick={() => { setShowShortConfirm(false); openMethodPicker('short'); }} style={{ flex: 1, padding: '12px', borderRadius: '10px', border: 'none', background: '#e65100', color: '#fff', fontSize: '14px', fontWeight: '700', cursor: 'pointer' }}>確認付款</button>
            </div>
          </div>
        </div>
      )}

      {/* Checkout button — only show for free/paid non-short reservations outside grace period */}
      {!readOnly && localStatus === 'checked_in' && !needsPayment && !isShortSession && !isPaidPendingExit && (
        <button type="button" onClick={handleCheckout} disabled={checkingOut}
          style={{ width: '100%', marginTop: '16px', padding: '13px', border: 'none', borderRadius: '10px', background: '#e53935', color: '#fff', fontSize: '15px', fontWeight: '600', cursor: 'pointer' }}>
          {checkingOut ? '處理中...' : '確認出場（結束使用）'}
        </button>
      )}

      {!readOnly && localStatus === 'confirmed' && !isShortSession && (
        <button type="button" onClick={handleCancel} disabled={cancelling}
          style={{ width: '100%', marginTop: '16px', padding: '12px', border: '1px solid #e0e0e0', borderRadius: '10px', background: '#fff', fontSize: '14px', color: '#666', cursor: 'pointer' }}>
          {cancelling ? '取消中...' : '取消此預約'}
        </button>
      )}

      {/* Custom confirm modal — replaces native confirm() to avoid URL in title */}
      {showMethodPicker && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.5)', zIndex: 520, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
          <div style={{ background: '#fff', borderRadius: '16px', padding: '24px', width: '320px', maxWidth: '100%' }}>
            <div style={{ fontSize: '16px', fontWeight: '700', marginBottom: '4px', textAlign: 'center' }}>選擇付款方式</div>
            <div style={{ fontSize: '13px', color: '#999', marginBottom: '18px', textAlign: 'center' }}>應付金額 ${effectivePrice}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button type="button" onClick={() => choosePayMethod('linepay')}
                style={{ padding: '13px', borderRadius: '10px', border: '1.5px solid #06C755', background: '#fff', color: '#06C755', fontSize: '15px', fontWeight: '700', cursor: 'pointer' }}>
                LINE Pay
              </button>
              <button type="button" onClick={() => choosePayMethod('newebpay')}
                style={{ padding: '13px', borderRadius: '10px', border: '1.5px solid #ddd', background: '#fff', color: '#333', fontSize: '15px', fontWeight: '700', cursor: 'pointer' }}>
                信用卡
              </button>
              <button type="button" onClick={() => choosePayMethod('newebpay')}
                style={{ padding: '13px', borderRadius: '10px', border: '1.5px solid #ddd', background: '#fff', color: '#333', fontSize: '15px', fontWeight: '700', cursor: 'pointer' }}>
                Apple Pay
              </button>
            </div>
            <button type="button" onClick={() => setShowMethodPicker(false)}
              style={{ width: '100%', marginTop: '14px', padding: '10px', border: 'none', background: 'none', color: '#999', fontSize: '13px', cursor: 'pointer' }}>
              取消
            </button>
          </div>
        </div>
      )}

      {confirmModal && (
        <ConfirmModal
          message={confirmModal.message}
          onConfirm={confirmModal.onConfirm}
          onCancel={() => setConfirmModal(null)}
        />
      )}

      {/* First-time payment email prompt */}
      {showEmailPrompt && (
        <EmailPromptModal
          saving={savingEmail}
          error={emailError}
          onConfirm={saveEmailAndContinue}
          onCancel={() => { setShowEmailPrompt(false); setEmailError(''); }}
        />
      )}
    </div>
  );
}

// ── Booking list card ─────────────────────────────────────────────────────────
function BookingCard({ r, onClick }) {
  const st = getStatusInfo(r.status, r.unpaidExit, r.paymentStatus);
  const dateStr = new Date(r.date).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short' });
  const slotsStr = (r.slots || []).map(s => SLOT_LABELS[s] || s).join(' + ');
  // 策略二（自由時段）用 durationPlanName/durationMinutes/startTime+endTime；
  // 策略一（固定時段）沿用 planName/slots + expectedCheckIn/expectedCheckOut。
  // 兩者都直接秀開始/結束時間在卡片上，不用點進去才看得到
  const isS2 = (r.strategy ?? 1) === 2;
  const planLabel = isS2 ? (r.durationPlanName || '') : (r.planName || slotsStr);
  const durationLabel = isS2 ? (r.durationMinutes === 0 ? '開館至閉館' : `${r.durationMinutes} 分鐘`) : '';
  const startSrc = isS2 ? r.startTime : r.expectedCheckIn;
  const endSrc   = isS2 ? r.endTime   : r.expectedCheckOut;
  const fmtTime = d => d ? new Date(d).toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' }) : '';
  const startLabel = fmtTime(startSrc);
  const endLabel   = fmtTime(endSrc);
  return (
    <div onClick={onClick} style={{ background: '#fff', borderRadius: '12px', padding: '14px 16px', marginBottom: '10px', boxShadow: '0 1px 5px rgba(0,0,0,0.07)', cursor: 'pointer' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
        <div style={{ fontWeight: '700', fontSize: '15px' }}>{r.venueName}</div>
        <span style={{ background: st.bg, color: st.color, padding: '3px 10px', borderRadius: '20px', fontSize: '12px', fontWeight: '600' }}>{st.label}</span>
      </div>
      <div style={{ fontSize: '13px', color: '#666', marginBottom: '4px' }}>
        {dateStr} · {planLabel}{durationLabel && `（${durationLabel}）`}
      </div>
      {(startLabel || endLabel) && (
        <div style={{ fontSize: '13px', color: '#666', marginBottom: '4px' }}>
          {startLabel}{startLabel && endLabel && ' – '}{endLabel}
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div style={{ fontSize: '14px', fontWeight: '600', color: '#c0392b' }}>
          {r.mode === 'walkin_short' && r.status === 'checked_in' ? <span style={{ color: '#1565c0' }}>⏱ 計時中</span> : r.totalPrice > 0 ? `$${r.totalPrice}` : ''}
        </div>
        <div style={{ fontSize: '12px', color: '#aaa' }}>點擊查看詳情 ›</div>
      </div>
    </div>
  );
}

// ── Sub-tab: 當前預約 ──────────────────────────────────────────────────────────
function ActiveBookingsTab({ list, loading, onStatusChanged }) {
  const [selected, setSelected] = useState(null);
  const active = list.filter(r =>
    r.status === 'confirmed' || r.status === 'checked_in' ||
    (r.status === 'completed' && r.unpaidExit && r.paymentStatus !== 'paid')
  );
  const hasLock = list.some(r => r.unpaidExit && r.paymentStatus !== 'paid');

  if (selected) {
    const fresh = list.find(r => r._id === selected._id) || selected;
    return (
      <DetailView
        r={fresh}
        onBack={() => setSelected(null)}
        onCancelled={id => { onStatusChanged(id, 'cancelled'); setSelected(null); }}
        onCompleted={(id, extras) => { onStatusChanged(id, 'completed', extras); setSelected(null); }}
        readOnly={false}
      />
    );
  }

  return (
    <div style={{ padding: '12px 16px', overflowY: 'auto', flex: 1 }}>
      {hasLock && (
        <div style={{ background: '#ffebee', border: '1px solid #ef9a9a', borderRadius: '10px', padding: '12px 14px', marginBottom: '12px', color: '#c62828', fontSize: '13px', lineHeight: '1.6' }}>
          ⚠️ 您有未完成付款的紀錄，暫時無法進行新預約。請點擊下方紀錄完成補付款，或聯絡工作人員。
        </div>
      )}
      {loading ? (
        <div style={{ textAlign: 'center', padding: '60px', color: '#aaa' }}>載入中...</div>
      ) : active.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '60px', color: '#aaa' }}>目前沒有進行中的預約</div>
      ) : active.map(r => <BookingCard key={r._id} r={r} onClick={() => setSelected(r)} />)}
    </div>
  );
}

// ── Sub-tab: 預約紀錄 ──────────────────────────────────────────────────────────
function HistoryTab({ list, loading }) {
  const [selected, setSelected] = useState(null);
  const history = list.filter(r =>
    (r.status === 'completed' && (!r.unpaidExit || r.paymentStatus === 'paid')) ||
    r.status === 'cancelled'
  );

  if (selected) {
    return (
      <DetailView
        r={selected}
        onBack={() => setSelected(null)}
        readOnly={true}
      />
    );
  }

  return (
    <div style={{ padding: '12px 16px', overflowY: 'auto', flex: 1 }}>
      {loading ? (
        <div style={{ textAlign: 'center', padding: '60px', color: '#aaa' }}>載入中...</div>
      ) : history.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '60px', color: '#aaa' }}>尚無歷史紀錄</div>
      ) : history.map(r => <BookingCard key={r._id} r={r} onClick={() => setSelected(r)} />)}
    </div>
  );
}

// ── Sub-tab: 個人資料 ──────────────────────────────────────────────────────────
function PersonalInfoTab({ user }) {
  const [email, setEmail]       = useState('');
  const [editing, setEditing]   = useState(false);
  const [draft, setDraft]       = useState('');
  const [saving, setSaving]     = useState(false);
  const [error, setError]       = useState('');
  const [loaded, setLoaded]     = useState(false);

  useEffect(() => {
    fetchMyProfile()
      .then(data => setEmail(data.email || ''))
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  async function handleSave() {
    const trimmed = draft.trim();
    setSaving(true);
    setError('');
    try {
      await updateMyProfile(trimmed);
      setEmail(trimmed);
      setEditing(false);
    } catch (e) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ padding: '24px 16px', overflowY: 'auto', flex: 1 }}>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', marginBottom: '28px' }}>
        {user?.pictureUrl ? (
          <img src={user.pictureUrl} alt="" style={{ width: '80px', height: '80px', borderRadius: '50%', objectFit: 'cover', marginBottom: '12px' }} />
        ) : (
          <div style={{ width: '80px', height: '80px', borderRadius: '50%', background: '#e0e0e0', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '32px', marginBottom: '12px' }}>
            {(user?.displayName || '?')[0]}
          </div>
        )}
        <div style={{ fontSize: '18px', fontWeight: '700' }}>{user?.displayName || '—'}</div>
      </div>

      <div style={{ background: '#fff', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 6px rgba(0,0,0,0.08)' }}>
        <InfoRow label="LINE 名稱" value={user?.displayName || '—'} />
        <InfoRow label="LINE User ID" value={user?.userId || '—'} />
      </div>

      <div style={{ background: '#fff', borderRadius: '12px', padding: '16px', boxShadow: '0 1px 6px rgba(0,0,0,0.08)', marginTop: '12px' }}>
        <div style={{ fontSize: '13px', fontWeight: '700', color: '#333', marginBottom: '4px' }}>付款信箱</div>
        <div style={{ fontSize: '12px', color: '#aaa', marginBottom: '10px' }}>付款時會自動帶入藍新金流頁面，不用重複輸入</div>
        {editing ? (
          <>
            <input
              type="email" value={draft} onChange={e => setDraft(e.target.value)}
              placeholder="your@email.com" autoFocus
              style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: '8px', border: '1.5px solid #ddd', fontSize: '15px', marginBottom: '8px' }}
            />
            {error && <div style={{ color: '#e53935', fontSize: '12px', marginBottom: '8px' }}>{error}</div>}
            <div style={{ display: 'flex', gap: '8px' }}>
              <button onClick={() => { setEditing(false); setError(''); }} style={{ flex: 1, padding: '9px', border: '1px solid #ddd', borderRadius: '8px', background: '#fff', fontSize: '14px', cursor: 'pointer', color: '#444' }}>取消</button>
              <button onClick={handleSave} disabled={saving} style={{ flex: 1, padding: '9px', border: 'none', borderRadius: '8px', background: '#111', color: '#fff', fontSize: '14px', fontWeight: '600', cursor: saving ? 'not-allowed' : 'pointer' }}>
                {saving ? '儲存中...' : '儲存'}
              </button>
            </div>
          </>
        ) : (
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span style={{ fontSize: '14px', color: email ? '#222' : '#bbb' }}>
              {loaded ? (email || '尚未設定') : '載入中...'}
            </span>
            <button onClick={() => { setDraft(email); setEditing(true); }} style={{ padding: '5px 14px', borderRadius: '6px', border: '1px solid #d0d9e6', background: '#fff', fontSize: '12px', cursor: 'pointer', color: '#444', fontWeight: '500' }}>
              {email ? '編輯' : '新增'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ── Main ProfilePage ─────────────────────────────────────────────────────────
// ── Sub-tab: 時數餘額 ─────────────────────────────────────────────────────────
function HourBalanceTab() {
  const [purchases, setPurchases] = useState([]);
  const [loading, setLoading]     = useState(true);

  useEffect(() => {
    fetchMyHourPurchases()
      .then(data => setPurchases(Array.isArray(data) ? data : []))
      .catch(() => setPurchases([]))
      .finally(() => setLoading(false));
  }, []);

  const totalRemaining = purchases.reduce((s, p) => s + (p.totalMinutes - p.usedMinutes), 0);

  function fmtMinutes(m) {
    const h = Math.floor(m / 60);
    const min = m % 60;
    if (h > 0 && min > 0) return `${h} 小時 ${min} 分鐘`;
    if (h > 0) return `${h} 小時`;
    return `${min} 分鐘`;
  }

  return (
    <div style={{ padding: '16px', overflowY: 'auto', flex: 1 }}>
      {loading ? (
        <div style={{ textAlign: 'center', padding: '60px', color: '#aaa' }}>載入中...</div>
      ) : (
        <>
          <div style={{ background: '#7B61FF', borderRadius: '14px', padding: '20px', color: '#fff', textAlign: 'center', marginBottom: '16px' }}>
            <div style={{ fontSize: '13px', opacity: 0.85, marginBottom: '6px' }}>目前可用時數餘額</div>
            <div style={{ fontSize: '36px', fontWeight: '800' }}>{totalRemaining > 0 ? fmtMinutes(totalRemaining) : '0 分鐘'}</div>
            {purchases.length > 0 && (
              <div style={{ fontSize: '12px', opacity: 0.7, marginTop: '6px' }}>共 {purchases.length} 筆有效方案</div>
            )}
          </div>

          {purchases.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '40px 16px', color: '#aaa', fontSize: '14px' }}>
              目前沒有有效的預購時數<br />
              <span style={{ fontSize: '13px' }}>可於首頁「⏱ 預購時數」購買方案</span>
            </div>
          ) : purchases.map(p => {
            const remaining = p.totalMinutes - p.usedMinutes;
            const pct = Math.round((remaining / p.totalMinutes) * 100);
            const expiry = new Date(p.expiresAt).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' });
            return (
              <div key={p._id} style={{ background: '#fff', borderRadius: '12px', padding: '14px 16px', marginBottom: '10px', boxShadow: '0 1px 5px rgba(0,0,0,0.07)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                  <div style={{ fontWeight: '600', fontSize: '15px' }}>{p.packageName}</div>
                  <div style={{ fontSize: '13px', color: '#888' }}>到期：{expiry}</div>
                </div>
                <div style={{ fontSize: '13px', color: '#666', marginBottom: '8px' }}>
                  剩餘 <strong style={{ color: '#7B61FF' }}>{fmtMinutes(remaining)}</strong>
                  <span style={{ color: '#bbb' }}> / {fmtMinutes(p.totalMinutes)}</span>
                </div>
                <div style={{ height: '6px', background: '#f0f0f0', borderRadius: '3px', overflow: 'hidden' }}>
                  <div style={{ height: '100%', width: `${pct}%`, background: pct > 30 ? '#7B61FF' : '#e65100', borderRadius: '3px' }} />
                </div>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

const SUB_TABS = ['當前預約', '任務/折扣', '時數', '預約紀錄', '個人資料'];

export default function ProfilePage({ user }) {
  const [subTab, setSubTab] = useState(0);
  const [list, setList]     = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    _fetchMyReservations()
      .then(data => setList(Array.isArray(data) ? data : []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  function handleStatusChanged(id, newStatus, extras = {}) {
    setList(l => l.map(r => r._id === id ? { ...r, status: newStatus, ...extras } : r));
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' }}>
      {/* Sub-tab bar */}
      <div style={{ display: 'flex', borderBottom: '1px solid #eee', background: '#fff', flexShrink: 0 }}>
        {SUB_TABS.map((t, i) => (
          <button
            key={t}
            type="button"
            onClick={() => setSubTab(i)}
            style={{
              flex: 1, padding: '12px 2px', border: 'none', background: 'none',
              fontSize: '13px', fontWeight: subTab === i ? '700' : '400',
              color: subTab === i ? '#111' : '#888',
              borderBottom: subTab === i ? '2px solid #111' : '2px solid transparent',
              cursor: 'pointer'
            }}
          >{t}</button>
        ))}
      </div>

      {/* Sub-tab content */}
      {subTab === 0 && <ActiveBookingsTab list={list} loading={loading} onStatusChanged={handleStatusChanged} />}
      {subTab === 1 && <TasksTab />}
      {subTab === 2 && <HourBalanceTab />}
      {subTab === 3 && <HistoryTab list={list} loading={loading} />}
      {subTab === 4 && <PersonalInfoTab user={user} />}
    </div>
  );
}
