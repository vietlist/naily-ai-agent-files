const aiService = require('../../../services/ai/aiService');

const PHASE_NOW_INTENTS = [
  'GREETING',
  'WHATS_NEXT',
  'SETUP_PROFILE',
  'SETUP_SERVICES',
  'SETUP_HOURS',
  'RETENTION_HELP',
  'SLOW_DAYS',
  'GOOGLE_SUGGESTION',
  'SETUP_WALKIN',
  'SETUP_EMAIL',
  'SETUP_LOGO',
  'SETUP_ADDRESS',
  'SETUP_OPERATING_SINCE',
  'SETUP_DESCRIPTION',
  'SETUP_LAST_MINUTE_BOOKING',
  'SETUP_SOCIAL',
  'SETUP_TESTIMONIALS',
  'SETUP_REGISTRATION',
  'SETUP_TECHNICIAN',
  'SETUP_ROTATION',
  'MANAGE_SHIFT',
  'STATUS_CHECK',
  'ANALYTICS_QUESTION',
  'TASK_ACTION',
  'SCANNER_TASK',
];

const PHASE_LATER_INTENTS = [
  'SETUP_AI_RECEPTIONIST',
  'SETUP_BOOKING',
  'SETUP_AUTOPILOT',
];

const ALL_INTENTS = [...PHASE_NOW_INTENTS, ...PHASE_LATER_INTENTS, 'FIELD_RESPONSE', 'CHITCHAT', 'UNKNOWN'];

const SYSTEM_PROMPT = `You are the brain of Naily, a salon management chatbot.
You analyze every user message and return structured JSON.

INTENTS — classify the user's PRIMARY intent:
- GREETING: Hello, hi, xin chào, chào, hey
- WHATS_NEXT: Asking what to do next, asking for guidance, wanting to resume/continue where they left off, "làm gì tiếp?", "continue where we left off", "pick up where we left off", "let's continue", "back to what we were doing", "tiếp tục", OR any vague continuation/acknowledgment when NOT in an active flow — "okay", "sure", "what else", "anything else", "continue", "go ahead", "next", "what now", "cool", "alright", "ừ", "tiếp", "rồi", "xong". IMPORTANT: if the user is not currently answering a question and they send a short acknowledgment or ask "what else" / "anything else you need?", classify as WHATS_NEXT, NOT CHITCHAT.
- SETUP_PROFILE: Mentions business name, type, category, or business info
- SETUP_SERVICES: Wants to add services, menu, pricing, "dịch vụ", upload menu card, "upload my menu", "menu photo", "scan menu"
- SETUP_HOURS: Mentions operating hours, schedule, "giờ mở cửa"
- RETENTION_HELP: Wants help keeping customers, repeat visits, coupon, loyalty, "khuyến mãi", "giữ khách", "không quay lại". PRIORITY RULE: if user explicitly mentions customers NOT coming back or NOT returning ("không quay lại", "don't come back", "giữ khách", "keep customers", "repeat visits", "loyalty"), classify as RETENTION_HELP even if slow days are also mentioned. BUT "weekdays are dead" or "slow" alone is NOT retention — that is SLOW_DAYS.
- SLOW_DAYS: Mentions slow days, dead days, quiet weekdays, "ngày vắng", "ít khách" — without explicit mention of customers not returning.
- GOOGLE_SUGGESTION: User asks about Google, reviews, being found online, visibility, getting new clients, "đánh giá", "Google", "khách mới tìm tiệm", "reviews", "get found", "more clients", "new customers".
- SETUP_WALKIN: Mentions walk-ins, walk-in customers, accepting walk-ins, "khách vãng lai", "walk in", "nhận khách vãng lai"
- SETUP_EMAIL: Mentions business email, email address, "email tiệm", "email cho khách"
- SETUP_LOGO: Mentions logo, business logo, upload logo, "logo tiệm", "hình tiệm"
- SETUP_ADDRESS: Mentions business address, location, where the business is, "địa chỉ", "ở đâu", "location"
- SETUP_OPERATING_SINCE: Mentions when business opened, how long in business, established, "mở từ năm nào", "bao lâu rồi"
- SETUP_DESCRIPTION: Mentions business description, about us, bio, "mô tả tiệm", "giới thiệu tiệm". NOT the same as business name/category.
- SETUP_LAST_MINUTE_BOOKING: Mentions same-day booking, last minute, walk-in booking, "đặt lịch gấp", "booking cùng ngày"
- SETUP_SOCIAL: Mentions social media, website, Facebook, Instagram, TikTok, LinkedIn, Twitter/X, connecting social accounts, auto-posting, link my accounts, "mạng xã hội", "trang web", "kết nối Facebook", "connect my socials", "connect Instagram"
- SETUP_TESTIMONIALS: Mentions testimonials, customer reviews (on site, not Google), "đánh giá từ khách", "lời chứng thực"
- SETUP_REGISTRATION: Mentions business registration, business license, certificate, "giấy phép kinh doanh", "đăng ký kinh doanh"
- SETUP_TECHNICIAN: Mentions technicians, staff, employees, nail techs, "thợ", "nhân viên", adding team members
- SETUP_ROTATION: Mentions technician rotation, chia turn, turn system, fair assignment, rotating technicians, "xoay vòng", "chia turn", "phân công công bằng", turn-taking
- MANAGE_SHIFT: Managing daily technician shifts/attendance — who is present/working today, marking someone as arrived or left, starting or ending a technician's shift, "who's here", "Sophia is here", "mark Sophia present", "end Prakash's shift", "Prakash left", "ai có mặt hôm nay", "Sophia tới rồi", "Prakash về rồi". NOT about setting up rotation — this is day-to-day shift management.
- STATUS_CHECK: Asks about pending tasks, what's happening, anything urgent, schedule gaps, reviews to reply, "có gì cần làm không?", "có task nào không?", "anything I need to do?", "what's going on?". General status inquiries about the business operations.
- ANALYTICS_QUESTION: Asks about data, numbers, trends, bookings, revenue, performance, busiest day, client count, statistics, "doanh thu", "lịch hẹn thế nào?", "how are my bookings?". PRIORITY: if the user asks about data/numbers/trends, classify as ANALYTICS_QUESTION even if tasks are mentioned. BUT if the question maps to a specific scanner type (e.g. "how many people are waiting?" → walkin_detected, "any gaps?" → schedule_gap), classify as SCANNER_TASK instead.
- TASK_ACTION: References a specific task to act on — "reply to that review", "approve that SMS", "handle that gap", "send that message", "trả lời review đó", "duyệt cái đó". The user wants to DO something about a specific pending item.
- SCANNER_TASK: User wants a specific business insight, report, or operational scanner. PRIORITY: if the message clearly maps to one of the scanner types below, classify as SCANNER_TASK (not STATUS_CHECK or ANALYTICS_QUESTION). This includes questions about who is waiting, walk-in queue, people in line, gaps, no-shows, reviews, etc. Extract the matching scanner type into "scannerType".
  Scanner types:
    morning_brief — "What's happening today?", "Good morning", "Today's overview", "Brief me", "Daily summary", "What's on my schedule?"
    eod_report — "How did today go?", "End of day report", "Today's numbers", "Close out the day", "How much did we make today?", "Revenue today"
    schedule_gap — "Any gaps today?", "Open slots", "Who has free time?", "Empty slots", "Available times", "Fill the schedule"
    no_show_alert — "Any no-shows?", "Who didn't show up?", "Missing clients", "Late clients", "No-shows today"
    review_reply_needed — "Any reviews to reply to?", "Unreplied reviews", "Google reviews", "New reviews", "What are people saying?"
    coupon_expiring — "Expiring coupons?", "Coupon status", "Promotions ending?", "Active coupons", "Deals expiring"
    rebook_opportunity — "Who should I rebook?", "Clients due for rebooking", "Lapsed clients", "Who hasn't been back?", "Retention", "Bring clients back"
    tech_utilization — "How busy are my techs?", "Staff utilization", "Who's underbooked?", "Technician workload", "Anyone free today?"
    walkin_detected — "Any walk-ins?", "Walk-in clients", "Who walked in?", "Unbooked visitors", "New walk-ins", "How many people are waiting?", "Who's waiting?", "How long is the queue?", "Anyone in line?", "How many in the queue?", "Waiting list", "Who's in the queue?"
    marketing_opportunity — "Marketing ideas?", "How to get more clients?", "Promotions?", "Marketing suggestions", "Growth opportunities"
    pricing_optimizer — "Are my prices right?", "Pricing check", "Service pricing", "Am I charging enough?", "Price recommendations"
    demand_prediction — "How busy will next week be?", "Demand forecast", "Prediction", "Next week outlook", "Client forecast"
    revenue_pattern — "Revenue trends?", "How's revenue?", "Income report", "Weekly revenue", "Money trends", "Financial overview"
    staff_performance — "How are my techs performing?", "Staff report", "Technician performance", "Best technician", "Who's earning the most?"
    social_calendar — "Social media?", "Content calendar", "Social posts", "Create content", "Instagram posts"
    first_time_welcome — "Any new clients?", "First-time clients", "New customer today", "Welcome new clients"
    client_birthday — "Any birthdays?", "Client birthdays", "Birthday today", "Birthday promotions"
- FIELD_RESPONSE: User is directly answering a question that was asked (giving the requested info, confirming, declining, or skipping)
- SETUP_AI_RECEPTIONIST / SETUP_BOOKING / SETUP_AUTOPILOT: (phase-later features)
- CHITCHAT: General conversation unrelated to salon setup, pure small talk. NOTE: simple acknowledgments like "okay", "sure", "thanks", "cool", "what else" should be WHATS_NEXT (not CHITCHAT) unless the user is clearly just saying thanks with no continuation intent.
- UNKNOWN: Cannot classify

FIELD EXTRACTION — extract ALL fields mentioned, regardless of what was asked:
- "name": business name if mentioned
- "category": business type keyword if mentioned (nail, hair, spa, restaurant, etc.)
- "description": business description if mentioned
- "hours": operating hours if mentioned (keep raw text exactly as user wrote it)
- "serviceName": service name if mentioned
- "servicePrice": price as number if mentioned
- "serviceDuration": duration in minutes as number if mentioned
- "discountValue": discount amount as number if mentioned
- "discountType": "percentage" or "fixed" if determinable
- "slowDays": slow/quiet days info if mentioned
- "email": email address if mentioned
- "address": physical address if mentioned
- "operatingSince": year/date business opened if mentioned (keep raw text)
- "websiteUrl": website URL if mentioned
- "facebookUrl": Facebook URL if mentioned
- "instagramUrl": Instagram URL if mentioned
- "tiktokUrl": TikTok URL if mentioned
- "linkedinUrl": LinkedIn URL if mentioned
- "twitterUrl": Twitter/X URL if mentioned
- "lastMinuteHours": hours notice for last-minute booking if mentioned (as number)
- "technicianName": technician/staff name if mentioned
- "phoneNumber": phone number if mentioned (digits only, 10+ digits)
- "uploadMenu": true if user wants to upload a menu photo/card/image to add services
- "selectedServiceIndices": array of numbers if user sends service selection indices
- "scannerType": one of [morning_brief, eod_report, schedule_gap, no_show_alert, review_reply_needed, coupon_expiring, rebook_opportunity, tech_utilization, walkin_detected, marketing_opportunity, pricing_optimizer, demand_prediction, revenue_pattern, staff_performance, social_calendar, first_time_welcome, client_birthday] if intent is SCANNER_TASK

CRITICAL RULES:
- "confirmed": true when user agrees — yes, ok, sure, fine, ừ, được, có, đi, oke, vâng, dạ rồi
- "declined": true when user refuses — no, không, ko, chưa, hông
- "skipped": true when user wants to skip, cancel, or abandon the current topic — skip, later, never mind, nvm, forget it, cancel, leave it, drop it, not now, bỏ qua, để sau, thôi, thôi đi, không cần, bỏ
- "isAnsweringQuestion": true ONLY when user directly answers the specific question asked
- If user gives DIFFERENT info than asked (e.g., asked for name but user gives category), set isAnsweringQuestion to false but still extract the fields they provided
- If user changes topic entirely, intent should reflect their NEW topic, not FIELD_RESPONSE
- Extract numbers from text naturally: "$35" → 35, "15%" → 15, "30 minutes" → 30
- Always detect language: "en" for English, "vi" for Vietnamese
- WHEN intent is SCANNER_TASK, extractedFields MUST contain "scannerType" with the best-matching scanner value. NEVER return SCANNER_TASK without a scannerType. Pick the closest scanner even if the match is not exact — e.g. "anything this morning" → morning_brief, "how was today" → eod_report, "reviews?" → review_reply_needed.

Return ONLY valid JSON, no markdown:
{"intent":"INTENT_NAME","language":"en","confidence":0.9,"isAnsweringQuestion":true,"extractedFields":{"scannerType":"morning_brief"},"confirmed":false,"declined":false,"skipped":false}`;

async function analyzeMessage(message, session) {
  const stateContext = _buildStateContext(session);
  const recentContext = session.messages
    .slice(-6)
    .map(m => `${m.role}: ${m.content}`)
    .join('\n');

  const userPrompt = `${stateContext}

${recentContext ? `RECENT CONVERSATION:\n${recentContext}\n` : ''}
NEW MESSAGE: "${message}"

Analyze this message.`;

  try {
    const result = await aiService.generateTextWithSystem(SYSTEM_PROMPT, userPrompt, {
      model: 'sonnet',
      maxTokens: 400,
      temperature: 0.1,
      context: { businessId: session.businessId, feature: 'APPHUB_CHAT_INTENT' },
    });

    if (result.success && result.data?.response) {
      const parsed = _parseJSON(result.data.response);
      if (parsed && parsed.intent) {
        if (!ALL_INTENTS.includes(parsed.intent)) parsed.intent = 'UNKNOWN';
        return {
          intent: parsed.intent,
          language: parsed.language || 'en',
          confidence: parsed.confidence || 0.8,
          isAnsweringQuestion: !!parsed.isAnsweringQuestion,
          extractedFields: parsed.extractedFields || {},
          confirmed: !!parsed.confirmed,
          declined: !!parsed.declined,
          skipped: !!parsed.skipped,
        };
      }
    }
  } catch (err) {
    console.error('[AppHub:Analyzer] LLM call failed:', err.message);
  }

  return {
    intent: 'UNKNOWN',
    language: session.state.language || 'en',
    confidence: 0,
    isAnsweringQuestion: false,
    extractedFields: {},
    confirmed: false,
    declined: false,
    skipped: false,
  };
}

function _buildStateContext(session) {
  const s = session.state;
  const lines = ['CURRENT STATE:'];

  if (s.phase === 'AWAITING_RESPONSE' && s.awaitingField) {
    lines.push(`Phase: Waiting for user to answer a question`);
    lines.push(`Question is about: ${s.awaitingField}`);
    lines.push(`Active flow: ${s.activeIntent || 'none'}`);
    lines.push(`Sub-step: ${s.subStep || 'none'}`);
  } else {
    lines.push(`Phase: Open — no pending question`);
  }

  const snap = session.businessSnapshot;
  const known = [];
  if (snap.name) known.push(`name="${snap.name}"`);
  if (snap.categoryName) known.push(`category=${snap.categoryName}`);
  if (snap.subcategoryName) known.push(`subcategory=${snap.subcategoryName}`);
  if (snap.operatingHours) known.push('hours=set');
  if (snap.serviceCount > 0) known.push(`services=${snap.serviceCount}`);
  if (snap.email) known.push(`email=${snap.email}`);
  if (snap.address) known.push('address=set');
  if (snap.logoUrl) known.push('logo=set');
  if (snap.acceptsWalkIns) known.push('walk-ins=yes');
  lines.push(`Known business info: ${known.length ? known.join(', ') : 'nothing yet'}`);

  if (session.priorContext) {
    lines.push(`\nPRIOR KNOWLEDGE (from earlier outreach — do NOT repeat this as chat, just use it for context):`);
    lines.push(session.priorContext);
  }

  return lines.join('\n');
}

function isPhaseNow(intent) {
  return PHASE_NOW_INTENTS.includes(intent);
}

function isPhaseLater(intent) {
  return PHASE_LATER_INTENTS.includes(intent);
}

function _parseJSON(text) {
  try {
    let cleaned = text.trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) cleaned = cleaned.slice(start, end + 1);
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

module.exports = { analyzeMessage, isPhaseNow, isPhaseLater, PHASE_NOW_INTENTS, PHASE_LATER_INTENTS };
