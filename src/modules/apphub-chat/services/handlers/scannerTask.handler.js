const VALID_SCANNERS = new Set([
  'morning_brief',
  'eod_report',
  'schedule_gap',
  'no_show_alert',
  'review_reply_needed',
  'coupon_expiring',
  'rebook_opportunity',
  'tech_utilization',
  'walkin_detected',
  'marketing_opportunity',
  'pricing_optimizer',
  'demand_prediction',
  'revenue_pattern',
  'staff_performance',
  'social_calendar',
  'first_time_welcome',
  'client_birthday',
]);

const SCANNER_KEYWORDS = {
  morning_brief:        ['morning', 'happening today', "today's overview", 'brief me', 'daily summary', "what's on", 'schedule today', 'good morning'],
  eod_report:           ['end of day', 'eod', 'how did today go', 'daily report', 'close out', 'how much did we make', 'revenue today', "today's numbers"],
  schedule_gap:         ['gap', 'open slot', 'free time', 'empty slot', 'available time', 'fill the schedule', 'openings'],
  no_show_alert:        ['no-show', 'no show', "didn't show", 'missing client', 'late client', 'not checked in'],
  review_reply_needed:  ['review', 'unreplied', 'google review', 'people saying', 'reply to'],
  coupon_expiring:      ['coupon', 'expiring', 'promotion ending', 'deals expiring', 'active coupon'],
  rebook_opportunity:   ['rebook', 'lapsed', "hasn't been back", 'retention', 'bring back', 'due for rebooking', 'overdue'],
  tech_utilization:     ['utilization', 'how busy are my tech', 'underbooked', 'workload', 'anyone free'],
  walkin_detected:      ['walk-in', 'walk in', 'walked in', 'unbooked visitor', 'waiting', 'queue', 'in line', 'how many people', 'who is waiting', "who's waiting", 'wait list', 'waiting list'],
  marketing_opportunity:['marketing idea', 'more client', 'growth opportunit', 'promotion idea', 'how to get more'],
  pricing_optimizer:    ['pricing', 'prices right', 'charging enough', 'price recommend', 'pricing check'],
  demand_prediction:    ['demand', 'forecast', 'prediction', 'next week', 'how busy will', 'client forecast'],
  revenue_pattern:      ['revenue trend', 'income report', 'weekly revenue', 'money trend', 'financial overview', "how's revenue"],
  staff_performance:    ['staff report', 'technician performance', 'best technician', 'earning the most', 'team performance', 'how are my tech'],
  social_calendar:      ['social media', 'content calendar', 'social post', 'instagram post', 'facebook content'],
  first_time_welcome:   ['new client', 'first-time', 'first time', 'first appointment', 'welcome new'],
  client_birthday:      ['birthday'],
};

function _inferScanner(message) {
  const lower = message.toLowerCase();
  for (const [scanner, keywords] of Object.entries(SCANNER_KEYWORDS)) {
    if (keywords.some(kw => lower.includes(kw))) return scanner;
  }
  return null;
}

async function handle(session, message, analysis) {
  let scannerType = analysis.extractedFields?.scannerType || null;
  if (!scannerType || !VALID_SCANNERS.has(scannerType)) {
    scannerType = _inferScanner(message);
  }

  return {
    responseTpl: {
      action: 'scanner_handoff',
      data: { scannerType },
    },
    stateUpdates: { phase: 'IDLE', activeIntent: null },
    handoff: {
      target: 'scanner',
      context: {
        businessId: session.businessId,
        scanner: scannerType,
        message,
      },
    },
  };
}

module.exports = { handle };
