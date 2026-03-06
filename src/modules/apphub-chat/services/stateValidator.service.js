/**
 * Silent State Validator
 *
 * Runs after every handler action to enforce business rules.
 * Prevents impossible states. Never user-visible.
 */

const prisma = require('../../../config/database');

const RULES = [
  {
    name: 'profile_complete_requires_name_and_category',
    check: (session) => {
      const snap = session.businessSnapshot;
      if (session.flags.profileComplete && (!snap.name || !snap.categoryId)) {
        return { flagUpdates: { profileComplete: false, profileStarted: !!snap.name || !!snap.categoryId } };
      }
      return null;
    },
  },
  {
    name: 'profile_complete_auto_set',
    check: (session) => {
      const snap = session.businessSnapshot;
      if (!session.flags.profileComplete && snap.name && snap.categoryId) {
        return { flagUpdates: { profileComplete: true, profileStarted: true } };
      }
      return null;
    },
  },
  {
    name: 'services_flag_requires_actual_services',
    check: (session) => {
      if (session.flags.servicesExist && (session.businessSnapshot.serviceCount || 0) === 0) {
        return { flagUpdates: { servicesExist: false, servicesPredefinedUsed: false } };
      }
      return null;
    },
  },
  {
    name: 'hours_flag_requires_actual_hours',
    check: (session) => {
      if (session.flags.hoursSet && !session.businessSnapshot.operatingHours) {
        return { flagUpdates: { hoursSet: false } };
      }
      return null;
    },
  },
  {
    name: 'coupon_requires_services',
    check: (session) => {
      if (session.flags.couponCreated && !session.flags.servicesExist) {
        return { flagUpdates: { couponCreated: false } };
      }
      return null;
    },
  },
  {
    name: 'slow_days_discussed_requires_hours',
    check: (session) => {
      if (session.flags.slowDaysDiscussed && !session.flags.hoursSet) {
        return { flagUpdates: { slowDaysDiscussed: false } };
      }
      return null;
    },
  },
  {
    name: 'description_requires_profile',
    check: (session) => {
      const snap = session.businessSnapshot;
      if (session.flags.descriptionSet && (!snap.name || !snap.categoryId)) {
        return { flagUpdates: { descriptionSet: false } };
      }
      return null;
    },
  },
  {
    name: 'testimonials_require_profile',
    check: (session) => {
      const snap = session.businessSnapshot;
      if (session.flags.testimonialsGenerated && (!snap.name || !snap.categoryId)) {
        return { flagUpdates: { testimonialsGenerated: false } };
      }
      return null;
    },
  },
  {
    name: 'technician_requires_services',
    check: (session) => {
      if (session.flags.defaultTechnicianCreated && !session.flags.servicesExist) {
        return { flagUpdates: { defaultTechnicianCreated: false } };
      }
      return null;
    },
  },
];

function validate(session) {
  let corrections = 0;

  for (const rule of RULES) {
    const fix = rule.check(session);
    if (fix) {
      if (fix.flagUpdates) Object.assign(session.flags, fix.flagUpdates);
      if (fix.snapshotUpdates) Object.assign(session.businessSnapshot, fix.snapshotUpdates);
      corrections++;
      console.log(`[StateValidator] Corrected: ${rule.name}`);
    }
  }

  return corrections;
}

async function deepValidate(session) {
  const bizId = session.businessId;
  if (!bizId) return validate(session);

  try {
    const [serviceCount, couponCount] = await Promise.all([
      prisma.business_custom_service.count({ where: { business_id: Number(bizId), is_active: true } }),
      prisma.coupon.count({ where: { business_id: Number(bizId), status: 'active' } }),
    ]);

    session.businessSnapshot.serviceCount = serviceCount;
    if (serviceCount > 0 && !session.flags.servicesExist) session.flags.servicesExist = true;
    if (serviceCount === 0 && session.flags.servicesExist) session.flags.servicesExist = false;
    if (couponCount > 0 && !session.flags.couponCreated) session.flags.couponCreated = true;
    if (couponCount === 0 && session.flags.couponCreated) session.flags.couponCreated = false;
  } catch (err) {
    console.error('[StateValidator] Deep validate failed:', err.message);
  }

  return validate(session);
}

module.exports = { validate, deepValidate };
