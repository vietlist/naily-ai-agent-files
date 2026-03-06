/**
 * Autopilot Readiness Calculator
 *
 * Read-only. Never triggers actions or auto-execution.
 * Computes what's present, what's missing, and overall readiness.
 *
 * Core requirements (must all be met for ready=true):
 *   profile, services, hours, address, email
 *
 * Enrichment (bonus score):
 *   description, promotion, google, technician
 */

const REQUIREMENTS = [
  {
    id: 'profile',
    label: { en: 'Business profile', vi: 'Thông tin tiệm' },
    weight: 15,
    core: true,
    check: (flags, snap) => !!(snap.name && snap.categoryId),
    missing: { en: 'Add your business name and category', vi: 'Thêm tên tiệm và loại hình' },
  },
  {
    id: 'services',
    label: { en: 'Services', vi: 'Dịch vụ' },
    weight: 25,
    core: true,
    check: (flags) => !!flags.servicesExist,
    missing: { en: 'Add at least one service', vi: 'Thêm ít nhất 1 dịch vụ' },
  },
  {
    id: 'hours',
    label: { en: 'Business hours', vi: 'Giờ mở cửa' },
    weight: 20,
    core: true,
    check: (flags) => !!flags.hoursSet,
    missing: { en: 'Set your operating hours', vi: 'Nhập giờ mở cửa' },
  },
  {
    id: 'address',
    label: { en: 'Address', vi: 'Địa chỉ' },
    weight: 10,
    core: true,
    check: (flags) => !!flags.addressSet,
    missing: { en: 'Add your business address', vi: 'Thêm địa chỉ tiệm' },
  },
  {
    id: 'email',
    label: { en: 'Email', vi: 'Email' },
    weight: 5,
    core: true,
    check: (flags) => !!flags.emailSet,
    missing: { en: 'Add your business email', vi: 'Thêm email tiệm' },
  },
  {
    id: 'description',
    label: { en: 'Description', vi: 'Mô tả' },
    weight: 5,
    core: false,
    check: (flags) => !!flags.descriptionSet,
    missing: { en: 'Add a business description', vi: 'Thêm mô tả tiệm' },
  },
  {
    id: 'promotion',
    label: { en: 'Promotion / Coupon', vi: 'Ưu đãi / Coupon' },
    weight: 10,
    core: false,
    check: (flags) => !!flags.couponCreated,
    missing: { en: 'Create a promotion to attract customers', vi: 'Tạo ưu đãi để thu hút khách' },
  },
  {
    id: 'google',
    label: { en: 'Google Business', vi: 'Google Business' },
    weight: 5,
    core: false,
    check: (flags) => !!flags.googleConnected,
    missing: { en: 'Connect Google Business for visibility', vi: 'Kết nối Google Business' },
  },
  {
    id: 'technician',
    label: { en: 'Technician', vi: 'Thợ' },
    weight: 5,
    core: false,
    check: (flags) => !!flags.defaultTechnicianCreated,
    missing: { en: 'Set up technicians for bookings', vi: 'Thêm thợ cho lịch hẹn' },
  },
];

function calculate(session, lang = 'en') {
  const flags = session.flags || {};
  const snap = session.businessSnapshot || {};

  let score = 0;
  const met = [];
  const missing = [];

  for (const req of REQUIREMENTS) {
    if (req.check(flags, snap)) {
      score += req.weight;
      met.push(req.id);
    } else {
      missing.push({
        id: req.id,
        label: req.label[lang] || req.label.en,
        hint: req.missing[lang] || req.missing.en,
      });
    }
  }

  const coreReady = REQUIREMENTS.filter(r => r.core).every(r => r.check(flags, snap));
  const nextSuggestion = missing.length > 0 ? missing[0].hint : null;

  return {
    ready: coreReady,
    score,
    maxScore: 100,
    met,
    missing,
    nextSuggestion,
  };
}

function getSummary(session, lang = 'en') {
  const r = calculate(session, lang);
  if (r.ready) {
    return lang === 'vi'
      ? 'Autopilot sẵn sàng khi anh/chị muốn bật.'
      : 'Autopilot is ready when you want to turn it on.';
  }
  return lang === 'vi'
    ? `Autopilot cần thêm: ${r.missing.map(m => m.label).join(', ')}`
    : `Autopilot needs: ${r.missing.map(m => m.label).join(', ')}`;
}

module.exports = { calculate, getSummary, REQUIREMENTS };
