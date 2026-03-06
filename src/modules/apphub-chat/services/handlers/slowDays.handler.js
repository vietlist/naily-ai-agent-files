const prisma = require('../../../../config/database');
const { parseOperatingHours } = require('../fieldExtractor.service');
const { createContextAwareCoupon } = require('../couponBuilder.service');

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};
  const lang = session.state.language || 'en';

  if (!snap.name || !snap.categoryId) {
    return {
      responseTpl: { action: 'needs_profile', data: { askedAbout: 'slow days' } },
      stateUpdates: { returnToIntent: 'SLOW_DAYS', phase: 'IDLE' },
    };
  }

  // Inline hours prereq
  if (!session.flags.hoursSet && subStep !== 'slowdays:collect_hours') {
    return {
      responseTpl: { action: 'slow_days_need_hours', data: {} },
      stateUpdates: {
        activeIntent: 'SLOW_DAYS', subStep: 'slowdays:collect_hours',
        phase: 'AWAITING_RESPONSE', awaitingField: 'operatingHours', awaitingType: 'text',
      },
      flagUpdates: { slowDaysDiscussed: true },
    };
  }

  // Collecting hours inline
  if (subStep === 'slowdays:collect_hours') {
    const parsedHours = fields._hoursParsed || (fields.hours ? await parseOperatingHours(fields.hours, session.businessId) : null);
    if (parsedHours && !parsedHours.raw) {
      await _updateBusinessHours(session.businessId, parsedHours);
      snap.operatingHours = parsedHours;
      session.flags.hoursSet = true;
      return {
        responseTpl: { action: 'hours_saved_ask_slow_days', data: {} },
        stateUpdates: { subStep: 'slowdays:ask_days', phase: 'AWAITING_RESPONSE', awaitingField: 'slowDays', awaitingType: 'text' },
        flagUpdates: { hoursSet: true },
        snapshotUpdates: { operatingHours: parsedHours },
      };
    }
    if (analysis.isAnsweringQuestion && message.trim()) {
      const raw = { raw: message.trim() };
      await _updateBusinessHours(session.businessId, raw);
      session.flags.hoursSet = true;
      return {
        responseTpl: { action: 'hours_saved_ask_slow_days', data: {} },
        stateUpdates: { subStep: 'slowdays:ask_days', phase: 'AWAITING_RESPONSE', awaitingField: 'slowDays', awaitingType: 'text' },
        flagUpdates: { hoursSet: true },
        snapshotUpdates: { operatingHours: raw },
      };
    }
    return {
      responseTpl: { action: 'slow_days_need_hours', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'operatingHours', awaitingType: 'text' },
    };
  }

  // User identified slow days → offer a coupon
  if (subStep === 'slowdays:ask_days') {
    const days = _parseDayNames(fields.slowDays || message.trim());

    if (session.flags.couponCreated) {
      return {
        responseTpl: { action: 'slow_days_already_has_coupon', data: { days } },
        stateUpdates: { subStep: 'slowdays:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { slowDaysDiscussed: true },
      };
    }

    if (!session.flags.servicesExist) {
      return {
        responseTpl: { action: 'slow_days_need_services', data: { days } },
        stateUpdates: { subStep: 'slowdays:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { slowDaysDiscussed: true },
      };
    }

    return {
      responseTpl: { action: 'slow_days_offer_coupon', data: { days } },
      stateUpdates: {
        activeIntent: 'SLOW_DAYS', subStep: 'slowdays:offer_coupon',
        phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm',
      },
      flagUpdates: { slowDaysDiscussed: true },
      collectionUpdates: { slowDaysDraft: { days } },
    };
  }

  // User accepts coupon offer → ask discount type
  if (subStep === 'slowdays:offer_coupon') {
    if (analysis.declined) {
      return {
        responseTpl: { action: 'flow_paused', data: {} },
        stateUpdates: { subStep: 'slowdays:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        collectionUpdates: { slowDaysDraft: null },
      };
    }
    if (analysis.confirmed || analysis.isAnsweringQuestion) {
      // If user also gave discount details in the same message
      if (fields.discountValue && fields.discountType) {
        const draft = session.collection.slowDaysDraft || {};
        draft.type = fields.discountType;
        draft.value = fields.discountValue;
        return {
          responseTpl: { action: 'confirm_slow_day_coupon', data: { type: draft.type, value: draft.value, days: draft.days } },
          stateUpdates: { subStep: 'slowdays:confirm', phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
          collectionUpdates: { slowDaysDraft: draft },
        };
      }
      return {
        responseTpl: { action: 'ask_slow_day_discount_type', data: {} },
        stateUpdates: { subStep: 'slowdays:ask_type', phase: 'AWAITING_RESPONSE', awaitingField: 'couponType', awaitingType: 'text' },
      };
    }
    return {
      responseTpl: { action: 'slow_days_offer_coupon', data: { days: (session.collection.slowDaysDraft || {}).days } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
    };
  }

  // Ask discount type
  if (subStep === 'slowdays:ask_type') {
    const draft = session.collection.slowDaysDraft || {};
    let type = fields.discountType || null;
    if (!type && analysis.isAnsweringQuestion) {
      const lower = message.toLowerCase();
      if (/percent|%|phần trăm/i.test(lower)) type = 'percentage';
      else if (/dollar|\$|tiền|fixed|amount|số tiền/i.test(lower)) type = 'fixed';
    }
    if (!type) {
      return {
        responseTpl: { action: 'ask_slow_day_discount_type', data: {} },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'couponType', awaitingType: 'text' },
      };
    }
    draft.type = type;

    if (fields.discountValue) {
      draft.value = fields.discountValue;
      return {
        responseTpl: { action: 'confirm_slow_day_coupon', data: { type, value: draft.value, days: draft.days } },
        stateUpdates: { subStep: 'slowdays:confirm', phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
        collectionUpdates: { slowDaysDraft: draft },
      };
    }

    return {
      responseTpl: { action: 'ask_slow_day_discount_value', data: { type } },
      stateUpdates: { subStep: 'slowdays:ask_value', phase: 'AWAITING_RESPONSE', awaitingField: 'couponValue', awaitingType: 'number' },
      collectionUpdates: { slowDaysDraft: draft },
    };
  }

  // Ask discount value
  if (subStep === 'slowdays:ask_value') {
    const draft = session.collection.slowDaysDraft || {};
    const value = fields.discountValue || _extractNumber(message);
    if (!value || value <= 0) {
      return {
        responseTpl: { action: 'ask_slow_day_discount_value', data: { type: draft.type } },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'couponValue', awaitingType: 'number' },
      };
    }
    draft.value = value;
    return {
      responseTpl: { action: 'confirm_slow_day_coupon', data: { type: draft.type, value, days: draft.days } },
      stateUpdates: { subStep: 'slowdays:confirm', phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
      collectionUpdates: { slowDaysDraft: draft },
    };
  }

  // Confirm → create
  if (subStep === 'slowdays:confirm') {
    const draft = session.collection.slowDaysDraft || {};
    if (analysis.confirmed) {
      try {
        const coupon = await createContextAwareCoupon(session.businessId, {
          discountType: draft.type,
          discountValue: draft.value,
          purpose: 'slow_days',
          targetDays: draft.days || [],
          lang,
          businessName: snap.name,
          categoryName: snap.subcategoryName || snap.categoryName,
        });

        return {
          responseTpl: {
            action: 'slow_day_coupon_created',
            data: {
              type: draft.type, value: draft.value, days: draft.days,
              code: coupon.code, name: coupon.name,
            },
          },
          stateUpdates: { subStep: 'slowdays:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
          flagUpdates: { couponCreated: true, slowDaysDiscussed: true },
          collectionUpdates: { slowDaysDraft: null },
        };
      } catch (err) {
        console.error('[AppHub:SlowDays] Coupon creation failed:', err.message);
        return {
          responseTpl: { action: 'slow_day_coupon_created', data: { type: draft.type, value: draft.value, days: draft.days } },
          stateUpdates: { subStep: 'slowdays:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
          flagUpdates: { couponCreated: true, slowDaysDiscussed: true },
          collectionUpdates: { slowDaysDraft: null },
        };
      }
    }
    if (analysis.declined) {
      return {
        responseTpl: { action: 'flow_paused', data: {} },
        stateUpdates: { subStep: 'slowdays:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        collectionUpdates: { slowDaysDraft: null },
      };
    }
    return {
      responseTpl: { action: 'confirm_slow_day_coupon', data: { type: draft.type, value: draft.value, days: draft.days } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
    };
  }

  // Re-entry: if we already have days from a previous discussion, go straight to coupon offer
  const previousDraft = session.collection.slowDaysDraft;
  if (previousDraft?.days?.length && session.flags.servicesExist && !session.flags.couponCreated) {
    return {
      responseTpl: { action: 'slow_days_offer_coupon', data: { days: previousDraft.days } },
      stateUpdates: {
        activeIntent: 'SLOW_DAYS', subStep: 'slowdays:offer_coupon',
        phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm',
      },
      flagUpdates: { slowDaysDiscussed: true },
    };
  }

  // Default entry: ask about slow days
  return {
    responseTpl: { action: 'ask_slow_days', data: {} },
    stateUpdates: { activeIntent: 'SLOW_DAYS', subStep: 'slowdays:ask_days', phase: 'AWAITING_RESPONSE', awaitingField: 'slowDays', awaitingType: 'text' },
    flagUpdates: { slowDaysDiscussed: true },
  };
}

function _parseDayNames(text) {
  if (!text) return [];
  const lower = String(text).toLowerCase();
  const days = [];
  if (/monday|mon\b|thứ 2|t2/i.test(lower)) days.push('Monday');
  if (/tuesday|tue\b|thứ 3|t3/i.test(lower)) days.push('Tuesday');
  if (/wednesday|wed\b|thứ 4|t4/i.test(lower)) days.push('Wednesday');
  if (/thursday|thu\b|thứ 5|t5/i.test(lower)) days.push('Thursday');
  if (/friday|fri\b|thứ 6|t6/i.test(lower)) days.push('Friday');
  if (/saturday|sat\b|thứ 7|t7/i.test(lower)) days.push('Saturday');
  if (/sunday|sun\b|cn|chủ nhật/i.test(lower)) days.push('Sunday');
  return days;
}

function _extractNumber(text) {
  const match = String(text).match(/[\d.]+/);
  return match ? parseFloat(match[0]) : null;
}

async function _updateBusinessHours(businessId, hoursData) {
  if (!businessId) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { operating_hours: hoursData } });
  } catch (err) {
    console.error('[AppHub:SlowDays] Hours update failed:', err.message);
  }
}

module.exports = { handle };
