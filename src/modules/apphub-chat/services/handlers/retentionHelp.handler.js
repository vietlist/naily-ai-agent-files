const { createContextAwareCoupon } = require('../couponBuilder.service');

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;
  const fields = analysis?.extractedFields || {};
  const lang = session.state.language || 'en';

  if (!snap.name || !snap.categoryId) {
    return {
      responseTpl: { action: 'needs_profile', data: { askedAbout: 'keeping customers coming back' } },
      stateUpdates: { returnToIntent: 'RETENTION_HELP', phase: 'IDLE' },
    };
  }
  if (!session.flags.servicesExist) {
    return {
      responseTpl: { action: 'needs_services', data: { askedAbout: 'keeping customers coming back' } },
      stateUpdates: { returnToIntent: 'RETENTION_HELP', phase: 'IDLE' },
    };
  }

  // ── Entry: if LLM extracted type + value from first message, go straight to confirm ──
  if (!subStep || subStep === 'retention:entry') {
    if (fields.discountValue && fields.discountType) {
      return {
        responseTpl: { action: 'confirm_coupon', data: { type: fields.discountType, value: fields.discountValue } },
        stateUpdates: {
          activeIntent: 'RETENTION_HELP', subStep: 'retention:confirm',
          phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm',
        },
        flagUpdates: { retentionDiscussed: true },
        collectionUpdates: { tempCouponDraft: { type: fields.discountType, value: fields.discountValue } },
      };
    }
    return {
      responseTpl: { action: 'ask_retention_type', data: {} },
      stateUpdates: {
        activeIntent: 'RETENTION_HELP', subStep: 'retention:ask_type',
        phase: 'AWAITING_RESPONSE', awaitingField: 'couponType', awaitingType: 'text',
      },
      flagUpdates: { retentionDiscussed: true },
    };
  }

  // ── Ask type ──
  if (subStep === 'retention:ask_type') {
    let type = fields.discountType || null;
    if (!type && analysis.isAnsweringQuestion) {
      const lower = message.toLowerCase();
      if (/percent|%|phần trăm/i.test(lower)) type = 'percentage';
      else if (/dollar|\$|tiền|fixed|amount|số tiền/i.test(lower)) type = 'fixed';
    }
    if (!type) {
      return {
        responseTpl: { action: 'ask_retention_type', data: {} },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'couponType', awaitingType: 'text' },
      };
    }

    if (fields.discountValue) {
      return {
        responseTpl: { action: 'confirm_coupon', data: { type, value: fields.discountValue } },
        stateUpdates: { subStep: 'retention:confirm', phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
        collectionUpdates: { tempCouponDraft: { type, value: fields.discountValue } },
      };
    }

    return {
      responseTpl: { action: 'ask_coupon_value', data: { type } },
      stateUpdates: { subStep: 'retention:ask_value', phase: 'AWAITING_RESPONSE', awaitingField: 'couponValue', awaitingType: 'number' },
      collectionUpdates: { tempCouponDraft: { type } },
    };
  }

  // ── Ask value ──
  if (subStep === 'retention:ask_value') {
    const draft = session.collection.tempCouponDraft || {};
    const value = fields.discountValue || _extractNumber(message);
    if (!value || value <= 0) {
      return {
        responseTpl: { action: 'ask_coupon_value', data: { type: draft.type } },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'couponValue', awaitingType: 'number' },
      };
    }
    draft.value = value;
    return {
      responseTpl: { action: 'confirm_coupon', data: { type: draft.type, value } },
      stateUpdates: { subStep: 'retention:confirm', phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
      collectionUpdates: { tempCouponDraft: draft },
    };
  }

  // ── Confirm → create via couponBuilder ──
  if (subStep === 'retention:confirm') {
    const draft = session.collection.tempCouponDraft || {};
    if (analysis.confirmed) {
      try {
        const coupon = await createContextAwareCoupon(session.businessId, {
          discountType: draft.type,
          discountValue: draft.value,
          purpose: 'retention',
          lang,
          businessName: snap.name,
          categoryName: snap.subcategoryName || snap.categoryName,
        });

        return {
          responseTpl: {
            action: 'coupon_created',
            data: {
              type: draft.type, value: draft.value,
              code: coupon.code, name: coupon.name,
              validTo: coupon.validTo,
            },
          },
          stateUpdates: { subStep: 'retention:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
          flagUpdates: { couponCreated: true },
          collectionUpdates: { tempCouponDraft: null },
        };
      } catch (err) {
        console.error('[AppHub:RetentionHelp] Coupon creation failed:', err.message);
        return {
          responseTpl: { action: 'coupon_created', data: { type: draft.type, value: draft.value } },
          stateUpdates: { subStep: 'retention:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
          flagUpdates: { couponCreated: true },
          collectionUpdates: { tempCouponDraft: null },
        };
      }
    }
    if (analysis.declined) {
      return {
        responseTpl: { action: 'flow_paused', data: {} },
        stateUpdates: { subStep: 'retention:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        collectionUpdates: { tempCouponDraft: null },
      };
    }
    return {
      responseTpl: { action: 'confirm_coupon', data: { type: draft.type, value: draft.value } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'confirmCoupon', awaitingType: 'confirm' },
    };
  }

  // Default entry
  return {
    responseTpl: { action: 'ask_retention_type', data: {} },
    stateUpdates: {
      activeIntent: 'RETENTION_HELP', subStep: 'retention:ask_type',
      phase: 'AWAITING_RESPONSE', awaitingField: 'couponType', awaitingType: 'text',
    },
    flagUpdates: { retentionDiscussed: true },
  };
}

function _extractNumber(text) {
  const match = String(text).match(/[\d.]+/);
  return match ? parseFloat(match[0]) : null;
}

module.exports = { handle };
