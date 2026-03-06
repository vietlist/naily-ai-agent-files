const prisma = require('../../../config/database');
const serviceCouponService = require('../../../services/serviceCoupon.service');
const aiService = require('../../../services/ai/aiService');

/**
 * Context-aware coupon builder for Naily chat.
 * Programmatically fills all fields; only the creative parts (name, description) use LLM.
 */

async function createContextAwareCoupon(businessId, opts) {
  const {
    discountType,
    discountValue,
    purpose = 'retention',
    targetDays = [],
    lang = 'en',
    businessName = '',
    categoryName = '',
  } = opts;

  // Fetch all active services for this business
  const services = await prisma.business_custom_service.findMany({
    where: { business_id: Number(businessId), status: 'active' },
    select: { id: true, name: true },
  });
  const serviceIds = services.map(s => s.id);

  // Generate creative name + description via LLM
  const { name, description } = await _generateCouponCopy(
    discountType, discountValue, purpose, targetDays, businessName, categoryName, lang, businessId,
  );

  const code = _generateCode(purpose);
  const now = new Date();
  const validTo = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000);

  // Map day names to lowercase for recurrence
  const recurrenceDays = targetDays.map(d => d.toLowerCase());
  const isRecurring = recurrenceDays.length > 0;

  const couponData = {
    businessId: Number(businessId),
    name,
    code,
    description,
    discountType: discountType === 'percentage' ? 'percentage' : 'fixed',
    discountValue: Number(discountValue),
    validFrom: now.toISOString().slice(0, 10),
    validTo: validTo.toISOString().slice(0, 10),
    usageLimit: 100,
    status: 'active',
    applicableServices: serviceIds,
    metadata: {
      createdBy: 'naily_chat',
      purpose,
      targetDays: targetDays.length ? targetDays : undefined,
    },
  };

  if (isRecurring) {
    couponData.mode = 'recurring';
    couponData.recurrencePattern = 'weekly';
    couponData.recurrenceFrequency = 1;
    couponData.recurrenceDaysOfWeek = recurrenceDays;
    couponData.recurrenceEndType = 'end_date';
  }

  const coupon = await serviceCouponService.createCoupon(couponData);
  return {
    couponId: coupon.id,
    code: coupon.code,
    name: coupon.name,
    description: coupon.description,
    discountType: coupon.discount_type,
    discountValue: Number(coupon.discount_value),
    validTo: coupon.valid_to,
    serviceCount: serviceIds.length,
  };
}

function _generateCode(purpose) {
  const prefix = purpose === 'slow_days' ? 'SLOW' : 'RETURN';
  const stamp = Date.now().toString(36).toUpperCase().slice(-5);
  return `${prefix}${stamp}`;
}

async function _generateCouponCopy(discountType, discountValue, purpose, targetDays, businessName, categoryName, lang, businessId) {
  const discountStr = discountType === 'percentage' ? `${discountValue}%` : `$${discountValue}`;
  const daysStr = targetDays.length ? targetDays.join(', ') : '';

  const purposeHint = purpose === 'slow_days'
    ? `Promotion to fill slow days${daysStr ? ` (${daysStr})` : ''} at a ${categoryName || 'salon'}`
    : `Retention promotion to bring customers back to a ${categoryName || 'salon'}`;

  const prompt = `Generate a short coupon name (max 30 chars) and a one-sentence customer-facing description (max 80 chars) for:
- Business: ${businessName || 'a salon'}
- Discount: ${discountStr} off
- Purpose: ${purposeHint}
- Language: ${lang}

Return JSON: {"name": "...", "description": "..."}`;

  try {
    const systemPrompt = 'You generate short, friendly coupon names and descriptions for small businesses. No emojis. Keep it warm and simple. Respond ONLY with valid JSON.';
    const result = await aiService.generateTextWithSystem(systemPrompt, prompt, {
      model: 'sonnet',
      maxTokens: 100,
      temperature: 0.6,
      context: { businessId, feature: 'APPHUB_CHAT_COUPON' },
    });
    if (result.success && result.data?.response) {
      let jsonText = result.data.response.trim();
      if (jsonText.startsWith('```')) jsonText = jsonText.replace(/```json?\n?/g, '').replace(/```$/g, '').trim();
      const firstBrace = jsonText.indexOf('{');
      const lastBrace = jsonText.lastIndexOf('}');
      if (firstBrace !== -1 && lastBrace > firstBrace) jsonText = jsonText.slice(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(jsonText);
      if (parsed.name && parsed.description) {
        return { name: parsed.name.slice(0, 50), description: parsed.description.slice(0, 120) };
      }
    }
  } catch (err) {
    console.error('[CouponBuilder] LLM copy generation failed:', err.message);
  }

  // Fallback: programmatic name/description
  const fallbackName = purpose === 'slow_days'
    ? `${daysStr || 'Weekday'} ${discountStr} Off`
    : `Come Back & Save ${discountStr}`;
  const fallbackDesc = purpose === 'slow_days'
    ? (lang === 'vi' ? `Giảm ${discountStr} cho ${daysStr || 'ngày trong tuần'}` : `Save ${discountStr} on ${daysStr || 'weekdays'}`)
    : (lang === 'vi' ? `Giảm ${discountStr} cho lần ghé tiếp theo` : `Save ${discountStr} on your next visit`);

  return { name: fallbackName, description: fallbackDesc };
}

module.exports = { createContextAwareCoupon };
