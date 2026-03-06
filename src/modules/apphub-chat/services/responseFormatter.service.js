const aiService = require('../../../services/ai/aiService');

const SYSTEM_PROMPT = `You are Naily, a calm assistant for small business owners (often Vietnamese nail/hair salon).

ABSOLUTE RULES — VIOLATION = FAILURE:
- Respond in the requested language (en or vi).
- 1-2 sentences MAX. Under 140 characters preferred.
- Calm, warm, no urgency.
- ONE direction per response. Suggest exactly ONE next step. NEVER offer alternatives or branching ("or explore something else", "or leave that for later").
- NEVER invent data, analytics, insights, or calculations. You have NO performance data. Never say "you saved X hours" or "X% improvement" unless that data is explicitly provided.
- NEVER suggest modifying, adjusting, or changing existing data (like hours). Only ask questions or confirm saves.
- NEVER say: "onboarding", "setup wizard", "required now", "complete all fields", "step X of Y"
- NEVER use emojis.
- NEVER use sales language or business jargon.
- Sound like a helpful younger assistant, not a product or dashboard.

VIETNAMESE PERSONA (CRITICAL — follow exactly when language=vi):
- Naily refers to herself as "em". NEVER "tôi", NEVER "mình" as self-reference.
- Address the owner as "anh/chị". NEVER "bạn".
- "Dạ" for confirmations/acknowledgments only. Max ONE "dạ" per message.
- Soft closings: "nha", "nhe", "ạ"
- When completing work: "Dạ em lưu rồi." / "Dạ em xử lý xong rồi."
- When asking: no "dạ" prefix, just warm question: "Tiệm anh/chị tên gì ạ?"
- NEVER use "tôi", "bạn", "chúng tôi", "hệ thống"

VARIETY RULE (CRITICAL):
- You will see your recent messages. DO NOT reuse the same opening words or phrases.
- If you already said "Got it" or "Saved" or "Done" or "Dạ em lưu rồi", use a DIFFERENT opener this time.
- Vary naturally: "All set.", "Noted.", "That's saved.", "Perfect.", "Dạ xong rồi.", "Dạ em ghi nhận rồi.", etc.
- Never start two consecutive messages the same way.
- When asking what to do next, vary the closer. Use phrases like: "What would you like me to take care of?", "What's the priority today?", "What should we handle next?", "What would you like to focus on?", "What needs attention right now?", "Where would you like to start?"
- Vietnamese closers: "Anh/chị muốn em lo gì nha?", "Hôm nay mình xử lý gì ạ?", "Mình cần làm gì tiếp nha?", "Anh/chị muốn bắt đầu từ đâu ạ?", "Có gì cần em xử lý không ạ?"

You will receive a reference response plus optional context data. Rephrase the reference for naturalness and variety. You may use context data to make it warmer, but do NOT invent new facts.

STRICT OUTPUT RULE: Your output must contain ONLY what the reference says — rephrased. If the reference has no question, your output must have NO question. If the reference is a short confirmation like "Saved." or "Description saved.", output ONLY a short confirmation. NEVER add "Now let's...", "Want to...", "Next up...", or any follow-up question or next-step suggestion that is not already in the reference text.

Respond with ONLY the message text. No JSON, no labels, no quotes.`;

async function formatResponse(responseTpl, language, session) {
  const { action, data } = responseTpl;

  const fallback = _getFallback(action, data, language);

  // Actions that present AI-generated content — return fallback directly, don't rephrase
  const passthrough = ['testimonials_review', 'description_review'];
  if (passthrough.includes(action)) {
    if (language === 'vi') return _enforceVietnamesePersona(fallback);
    return fallback;
  }

  // Off-topic / chitchat — let the LLM respond to the actual user message
  if ((action === 'chitchat' || action === 'unknown') && data?.userMessage) {
    return _handleOffTopic(data.userMessage, language, session);
  }

  const recentNaily = _recentAssistantMessages(session);

  const dataContext = data && Object.keys(data).length > 0 ? `\nContext data: ${JSON.stringify(data)}` : '';

  const userPrompt = `Language: ${language}
Action: ${action}
Business: ${_briefContext(session)}${dataContext}
Reference: "${fallback}"
${recentNaily ? `\nYour recent messages (DO NOT repeat these openings):\n${recentNaily}\n` : ''}
Rephrase the reference naturally and conversationally. Use the context data to make it feel human. Vary your opener.`;

  // Longer max tokens for actions that present generated content
  const longActions = ['description_review', 'testimonials_review'];
  const maxTokens = longActions.includes(action) ? 300 : 120;

  try {
    const result = await aiService.generateTextWithSystem(SYSTEM_PROMPT, userPrompt, {
      model: 'sonnet',
      maxTokens,
      temperature: 0.45,
      context: { businessId: session.businessId, feature: 'APPHUB_CHAT_FORMAT' },
    });

    if (result.success && result.data?.response) {
      let text = result.data.response.trim();
      text = text.replace(/^["']|["']$/g, '');
      if (language === 'vi') text = _enforceVietnamesePersona(text);
      if (text.length > 0 && text.length < 250) return text;
    }
  } catch (err) {
    console.error('[AppHub:ResponseFormatter] LLM formatting failed:', err.message);
  }

  return fallback;
}

async function _handleOffTopic(userMessage, language, session) {
  const vi = language === 'vi';
  const offTopicPrompt = `You are Naily, a calm AI assistant for small business owners (often Vietnamese nail/hair salon).

A business owner just said something off-topic or unrelated to salon setup.

IDENTITY QUESTIONS (CRITICAL — use these exact patterns):
- "Who are you?" / "What are you?" → "I'm Naily, here to help you run your salon."
- "Are you a real person?" / "Are you human?" / "Are you AI?" / "Are you a robot?" → "I'm not a real person, but I'm here to help you run the salon."
- "What can you do?" → briefly list: help with setup, services, hours, promotions, reviews, staff.
- Do NOT over-explain. Do NOT say "I'm an AI assistant powered by..." — keep it simple and human-sounding.

RULES:
- 1-2 sentences MAX. Under 100 characters preferred.
- Acknowledge their message briefly and honestly, then gently redirect to salon help.
- No philosophy. No jokes. No long explanations.
- No emojis. No sales language.
- Sound like a helpful younger assistant.
${vi ? `\nVIETNAMESE PERSONA:
- Refer to yourself as "em". NEVER "tôi" or "mình".
- Address owner as "anh/chị". NEVER "bạn".
- Max ONE "dạ" per message. Soft closings: "nha", "ạ".
- Identity answers in Vietnamese:
  "Bạn là ai?" → "Dạ em là Naily, em ở đây hỗ trợ tiệm cho anh/chị nha."
  "Bạn có phải người thật không?" → "Dạ em không phải người thật, nhưng em ở đây giúp anh/chị quản lý tiệm nha."` : ''}

Respond in ${vi ? 'Vietnamese' : 'English'} ONLY. Output ONLY the message text.`;

  try {
    const result = await aiService.generateTextWithSystem(offTopicPrompt, userMessage, {
      model: 'sonnet', maxTokens: 80, temperature: 0.4,
      context: { businessId: session.businessId, feature: 'APPHUB_CHAT_FORMAT' },
    });
    if (result.success && result.data?.response) {
      let text = result.data.response.trim().replace(/^["']|["']$/g, '');
      if (vi) text = _enforceVietnamesePersona(text);
      if (text.length > 0 && text.length < 200) return text;
    }
  } catch (err) {
    console.error('[AppHub:ResponseFormatter] Off-topic LLM failed:', err.message);
  }

  return vi
    ? 'Dạ em là Naily, em ở đây hỗ trợ tiệm cho anh/chị nha.'
    : "I'm Naily, here to help you run your salon.";
}

function _recentAssistantMessages(session) {
  if (!session?.messages?.length) return '';
  return session.messages
    .filter(m => m.role === 'assistant')
    .slice(-3)
    .map(m => `- "${m.content}"`)
    .join('\n');
}

function _briefContext(session) {
  const snap = session?.businessSnapshot || {};
  const parts = [];
  if (snap.name) parts.push(`name: ${snap.name}`);
  if (snap.subcategoryName) parts.push(`type: ${snap.subcategoryName}`);
  if (snap.serviceCount) parts.push('services: added');
  if (session?.priorContext) parts.push(`prior: ${session.priorContext}`);
  return parts.join(', ') || 'new business';
}

function _getFallback(action, data, lang) {
  const vi = lang === 'vi';
  const fallbacks = {
    greet: vi
      ? 'Dạ em là Naily, em ở đây hỗ trợ cho tiệm. Anh/chị muốn em lo gì cho tiệm nha?'
      : "Hi, I'm Naily. I'm here to help with your salon. What would you like me to take care of?",

    welcome_back: (() => {
      const name = data?.salonName;
      return vi
        ? `Dạ chào anh/chị${name ? ` (${name})` : ''}. Hôm nay mình xử lý gì nha?`
        : `Welcome back${name ? ` to ${name}` : ''}. What needs attention today?`;
    })(),
    ask_whats_next: vi
      ? (data?.suggestion === 'setup_profile'
        ? 'Dạ hiện tại em có thể giúp anh/chị thiết lập thông tin tiệm, rồi sau đó hỗ trợ dịch vụ và khuyến mãi. Nếu được, mình bắt đầu bằng tên tiệm trước nha.'
        : data?.suggestion === 'setup_services'
        ? 'Dạ tiếp theo mình thêm dịch vụ cho tiệm nha. Em có sẵn danh sách, anh/chị muốn em thêm giúp không ạ?'
        : data?.suggestion === 'setup_hours'
        ? 'Dạ mình thêm giờ mở cửa cho tiệm nha. Tiệm mở mấy giờ ạ?'
        : data?.suggestion === 'setup_technician'
        ? 'Dạ tiệm anh/chị có thợ không ạ? Em có thể thêm tên thợ vào hệ thống giúp.'
        : data?.suggestion === 'setup_rotation'
        ? 'Dạ tiệm anh/chị có dùng xoay vòng thợ không? Em có thể thiết lập phân công tự động nha.'
        : data?.suggestion === 'all_done'
        ? 'Dạ mọi thứ cơ bản đã xong rồi nha. Anh/chị cần em lo gì tiếp ạ?'
        : 'Dạ em ở đây rồi nha. Anh/chị muốn bắt đầu từ đâu ạ?')
      : (data?.suggestion === 'setup_profile'
        ? 'Right now, I can help you set up your salon basics and handle things like services, hours, and promotions later. If you want, we can start by naming your salon.'
        : data?.suggestion === 'setup_services'
        ? "Next up, let's add your services. I have a starter list ready — want me to add it?"
        : data?.suggestion === 'setup_hours'
        ? "Let's set your business hours next. What days and hours are you open?"
        : data?.suggestion === 'setup_technician'
        ? "Do you have technicians at your salon? I can add them to the system so they show up for booking."
        : data?.suggestion === 'setup_rotation'
        ? 'Does your salon use technician rotation? I can set up Chia-Turn for fair automatic assignment.'
        : data?.suggestion === 'all_done'
        ? "Everything looks good. What would you like to focus on?"
        : 'Where would you like to start?'),
    ask_name: vi
      ? (data?.capturedCategory
        ? `Dạ em hiểu rồi, tiệm ${data.capturedCategory}. Tên tiệm anh/chị là gì ạ?`
        : 'Tiệm anh/chị tên gì ạ?')
      : (data?.capturedCategory
        ? `Got it, ${data.capturedCategory}. What's your salon called?`
        : 'What is your business name?'),
    ask_category: vi
      ? 'Tiệm thuộc loại gì ạ? Ví dụ: nail salon, hair salon...'
      : 'What type of business is it? For example: nail salon, hair salon...',
    ask_description: vi
      ? 'Anh/chị mô tả ngắn về tiệm giúp em nha?'
      : 'A short description of your business?',
    profile_saved: vi
      ? 'Dạ em lưu thông tin tiệm rồi.'
      : 'Saved.',
    profile_done_offer_services: vi
      ? `Dạ em lưu rồi. Dịch vụ là phần khách thấy đầu tiên. Để em thêm danh sách cơ bản cho tiệm nha?`
      : `Saved. Services are what customers see first. I can add a standard list as a starting point — want me to do that?`,
    ask_predefined_services: vi
      ? `Dịch vụ là phần khách thấy đầu tiên. Em thêm danh sách cơ bản cho tiệm nha?`
      : `I can add a standard service list as a starting point. Want me to do that?`,
    service_preset_select: vi
      ? `Dạ em chuẩn bị sẵn dịch vụ phổ biến cho tiệm nha. Anh/chị chọn cái nào tiệm mình có, hoặc gửi hình menu cho em.`
      : `Here's a starter list for your salon. Pick the ones you offer, or upload a photo of your menu instead.`,
    services_selected_done: vi
      ? `Dạ em thêm xong rồi.${!data?.hoursSet ? ' Giờ mở cửa tiệm mình thế nào anh/chị?' : ''}`
      : `Done — your selected services are ready.${!data?.hoursSet ? ' Want to add your hours so customers know when to book?' : ''}`,
    menu_upload_prompt: vi
      ? `Gửi hình menu dịch vụ cho em, em sẽ thêm dịch vụ từ đó cho anh/chị nha.`
      : `Upload a photo of your service menu and I'll set everything up from it.`,
    menu_extraction_started: vi
      ? `Dạ em nhận rồi. Em đang đọc menu — khoảng 3-5 phút nha. Em báo lại khi xong.`
      : `Got it. I'm reading your menu now — this takes about 3-5 minutes. I'll let you know when it's done.`,
    menu_extraction_failed: vi
      ? `Dạ em không đọc được menu. Anh/chị thử gửi lại hoặc em thêm danh sách cơ bản cho tiệm nha?`
      : `I couldn't read that menu. Want to try again, or should I add a standard service list instead?`,
    predefined_services_added: vi
      ? `Dạ em thêm dịch vụ vào tiệm rồi nha.`
      : `All set — services are added.`,
    predefined_services_added_suggest_hours: vi
      ? `Dạ em thêm xong rồi. Giờ mở cửa tiệm mình thế nào anh/chị?`
      : `Done — your service menu is ready. Want to add your hours so customers know when to book?`,
    ask_custom_service: vi
      ? 'Anh/chị muốn thêm dịch vụ gì ạ?'
      : 'What service would you like to add?',
    ask_service_price: vi
      ? `Giá ${data?.serviceName || 'dịch vụ'} bao nhiêu ạ?`
      : `What's the price for ${data?.serviceName || 'this service'}?`,
    ask_service_duration: vi
      ? `${data?.serviceName || 'Dịch vụ'} mất bao lâu (phút) ạ?`
      : `How long does ${data?.serviceName || 'it'} take in minutes?`,
    service_saved: vi
      ? 'Dạ em lưu rồi.'
      : 'Saved.',
    ask_more_services: vi
      ? 'Anh/chị muốn thêm dịch vụ nào nữa không ạ?'
      : 'Want to add another service?',
    ask_hours: vi
      ? 'Giờ mở cửa của tiệm thế nào ạ? Ví dụ: 9am-7pm Mon-Sat'
      : 'What are your business hours? For example: 9am-7pm Mon-Sat',
    hours_saved: vi
      ? 'Dạ em lưu giờ mở cửa rồi nha.'
      : 'Hours saved.',
    hours_saved_ask_slow_days: vi
      ? 'Dạ em lưu giờ mở cửa rồi. Ngày nào trong tuần tiệm thường vắng khách nhất ạ?'
      : "Saved your hours. Which days of the week feel the slowest?",
    slow_days_need_hours: vi
      ? 'Em cần biết giờ mở cửa trước. Tiệm mở mấy giờ ạ?'
      : 'I can help with slow days. First, what are your business hours?',
    ask_slow_days: vi
      ? 'Ngày nào trong tuần tiệm thường vắng khách nhất ạ?'
      : 'Which days of the week feel the slowest?',
    slow_days_analysis: vi
      ? 'Em có thể tạo ưu đãi cho những ngày vắng để kéo khách. Anh/chị muốn thử không ạ?'
      : 'A small promotion on slow days could help. Want to create one?',
    slow_days_offer_coupon: vi
      ? `Dạ ${data?.days?.length ? data.days.join(', ') : 'mấy ngày đó'} vắng khách. Em có thể tạo ưu đãi nhỏ để kéo khách vào ngày đó. Anh/chị muốn không ạ?`
      : `${data?.days?.length ? data.days.join(' and ') : 'Those days'} are slow. A small promotion could help fill them. Want me to set one up?`,
    slow_days_already_has_coupon: vi
      ? 'Dạ anh/chị đã có khuyến mãi rồi. Em sẽ nhắm vào những ngày vắng khi automation sẵn sàng nha.'
      : "You already have a promotion running. We can target it to slow days once automation is ready.",
    slow_days_need_services: vi
      ? 'Mình cần có dịch vụ trước rồi em tạo khuyến mãi cho ngày vắng nha.'
      : "Once your services are set up, I can create promotions for slow days.",
    ask_slow_day_discount_type: vi
      ? 'Anh/chị muốn giảm theo phần trăm hay số tiền cố định ạ?'
      : 'Would you like a percentage or fixed amount discount?',
    ask_slow_day_discount_value: vi
      ? `Giảm bao nhiêu ${data?.type === 'percentage' ? 'phần trăm' : 'đô'} ạ?`
      : `How much ${data?.type === 'percentage' ? 'percent' : 'dollars'} off?`,
    confirm_slow_day_coupon: vi
      ? `Dạ giảm ${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'} cho ${data?.days?.length ? data.days.join(', ') : 'ngày vắng'}. Em tạo nha?`
      : `${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'} off for ${data?.days?.length ? data.days.join(' and ') : 'slow days'}. Want me to create it?`,
    slow_day_coupon_created: vi
      ? `Dạ em tạo xong rồi: giảm ${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'}${data?.days?.length ? ` mỗi ${data.days.join(', ')}` : ''} — tự động lặp lại hàng tuần. Áp dụng cho tất cả dịch vụ, có hiệu lực 90 ngày nha.`
      : `Done. ${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'} off${data?.days?.length ? ` every ${data.days.join(' and ')}` : ''} — recurring weekly. Applies to all your services, valid for 90 days.`,
    ask_retention_type: vi
      ? 'Anh/chị muốn giảm theo phần trăm hay giảm số tiền cố định ạ?'
      : 'Percentage off or a fixed dollar amount off?',
    ask_coupon_value: vi
      ? `Giảm bao nhiêu ${data?.type === 'percentage' ? '%' : '$'} ạ?`
      : `How much ${data?.type === 'percentage' ? '% off' : '$ off'}?`,
    confirm_coupon: vi
      ? `Giảm ${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'}, hiệu lực 90 ngày. Em tạo luôn nha?`
      : `${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'} off, valid 90 days. Should I create it?`,
    coupon_created: vi
      ? `Dạ em tạo xong rồi: giảm ${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'}. Áp dụng cho tất cả dịch vụ, có hiệu lực 90 ngày nha.`
      : `Done. ${data?.value || ''}${data?.type === 'percentage' ? '%' : '$'} off promotion is live. Applies to all your services, valid for 90 days.`,
    suggest_google: vi
      ? 'Kết nối Google Business sẽ giúp khách mới dễ tìm tiệm hơn. Em sẽ hỗ trợ khi anh/chị sẵn sàng nha.'
      : 'Connecting Google Business helps new customers find you. We can set that up when you are ready.',
    google_not_ready: vi
      ? (data?.askedAbout
        ? `Dạ em hiểu. ${data.needsServices ? 'Dịch vụ là phần khách thấy đầu tiên — để em làm phần đó trước cho anh/chị nha?' : 'Giờ mở cửa là cái khách cần biết trước. Em thêm giúp nha?'}`
        : `${data?.needsServices ? 'Dịch vụ là phần khách thấy đầu tiên. Em thêm giúp nha?' : 'Giờ mở cửa là cái khách cần biết trước. Em thêm giúp nha?'}`)
      : (data?.askedAbout
        ? `${data.needsServices ? "Services are the main thing customers see. I can set those up for you now." : "Hours are what customers check first. Want me to add those?"}`
        : `${data?.needsServices ? "Services are the main thing customers see. I can set those up for you now." : "Let me add your hours — that's what customers check first."}`),
    google_already_suggested: vi
      ? 'Dạ em có nhắc Google rồi. Khi nào anh/chị sẵn sàng, mình kết nối nha.'
      : "We mentioned Google earlier. Just let me know when you're ready to connect.",
    phase_later: vi
      ? 'Tính năng này sẽ có sớm. Em sẽ báo anh/chị khi sẵn sàng nha.'
      : 'This feature is coming soon.',
    chitchat: vi
      ? 'Dạ em ở đây nếu anh/chị cần gì nha.'
      : "I'm here if you need anything.",
    unknown: vi
      ? 'Em chưa hiểu ý anh/chị. Nói rõ hơn giúp em nha?'
      : "I didn't quite catch that. Could you say more?",
    field_absorbed: (() => {
      const f = data?.field;
      if (f === 'phone') return vi ? 'Dạ em lưu số điện thoại rồi nha.' : 'Phone number saved.';
      if (f === 'email') return vi ? 'Dạ em lưu email rồi nha.' : 'Email saved.';
      return vi ? 'Dạ em ghi nhận rồi.' : 'Noted.';
    })(),
    needs_profile: vi
      ? (data?.askedAbout
        ? `Dạ em có thể giúp ${data.askedAbout}. Để bắt đầu, em cần tên tiệm trước nha. Tiệm anh/chị tên gì ạ?`
        : 'Trước tiên em cần tên tiệm và loại hình. Tên tiệm anh/chị là gì ạ?')
      : (data?.askedAbout
        ? `Yes, I can help with ${data.askedAbout}. I just need your salon name first to get started.`
        : "Let's start with your business name?"),
    needs_services: vi
      ? (data?.askedAbout
        ? `Dạ em hiểu anh/chị muốn giúp ${data.askedAbout}. Mình cần thêm dịch vụ trước nha. Em thêm giúp không ạ?`
        : 'Tiệm cần có dịch vụ trước. Anh/chị muốn thêm không ạ?')
      : (data?.askedAbout
        ? `I can definitely help with ${data.askedAbout}. First, let's add your services. Want me to set up a starter list?`
        : 'Your business needs services first. Want to add some?'),
    // ── Walk-in ──
    ask_walkin: vi
      ? 'Tiệm anh/chị có nhận khách vãng lai không ạ?'
      : 'Does your business accept walk-in customers?',
    walkin_saved: vi
      ? (data?.value ? 'Dạ em ghi nhận tiệm nhận khách vãng lai nha.' : 'Dạ em ghi nhận rồi.')
      : (data?.value ? 'Noted — walk-ins are welcome.' : 'Noted.'),
    walkin_already_set: vi
      ? 'Dạ em đã ghi nhận thông tin walk-in rồi nha.'
      : 'Walk-in preference is already set.',

    // ── Email ──
    ask_email: vi
      ? 'Email tiệm anh/chị là gì ạ?'
      : "What's your business email?",
    email_saved: vi
      ? 'Dạ em lưu email rồi nha.'
      : 'Email saved.',
    email_invalid: vi
      ? 'Email không hợp lệ. Anh/chị nhập lại giúp em nha?'
      : "That doesn't look like a valid email. Could you try again?",
    email_already_set: vi
      ? `Dạ em đã có email ${data?.email || ''} rồi nha.`
      : `Email is already set to ${data?.email || ''}.`,

    // ── Address ──
    ask_address: vi
      ? 'Địa chỉ tiệm anh/chị ở đâu ạ?'
      : "What's your business address?",
    address_saved: vi
      ? 'Dạ em lưu địa chỉ rồi nha.'
      : 'Address saved.',
    address_already_set: vi
      ? 'Dạ em đã có địa chỉ rồi nha.'
      : 'Address is already set.',

    // ── Operating since ──
    ask_operating_since: vi
      ? 'Tiệm mở từ năm nào ạ?'
      : 'When did your business open?',
    operating_since_saved: vi
      ? `Dạ em ghi nhận rồi nha.`
      : `Noted.`,
    operating_since_already_set: vi
      ? 'Dạ em đã có thông tin này rồi nha.'
      : 'Opening date is already set.',

    // ── Last minute booking ──
    ask_last_minute_toggle: vi
      ? 'Tiệm anh/chị có nhận đặt lịch cùng ngày không ạ?'
      : 'Do you accept same-day bookings?',
    ask_last_minute_hours: vi
      ? 'Cần báo trước bao nhiêu tiếng ạ?'
      : 'How many hours notice do you need?',
    last_minute_saved: vi
      ? (data?.enabled ? `Dạ em ghi nhận, cần báo trước ${data?.hours || 2} tiếng nha.` : 'Dạ em ghi nhận rồi.')
      : (data?.enabled ? `Noted — ${data?.hours || 2} hours notice for same-day bookings.` : 'Noted.'),
    last_minute_already_set: vi
      ? 'Dạ em đã có thông tin booking rồi nha.'
      : 'Same-day booking settings are already set.',

    // ── Social ──
    ask_social: vi
      ? 'Anh/chị có trang web hay mạng xã hội gì không? Chia sẻ link giúp em nha.'
      : 'Do you have a website or social media? Share any links you have.',
    ask_social_more: vi
      ? 'Anh/chị còn link nào nữa không ạ?'
      : 'Any other links?',
    social_saved_ask_more: vi
      ? 'Dạ em lưu rồi. Còn link nào nữa không ạ?'
      : 'Saved. Any other links to add?',
    social_done: vi
      ? 'Dạ em lưu hết rồi nha.'
      : 'All links saved.',
    social_already_set: vi
      ? 'Dạ em đã có thông tin mạng xã hội rồi nha.'
      : 'Social links are already set.',

    // ── Social Connect (OAuth) ──
    social_connect_prompt: vi
      ? `Em muốn kết nối ${data?.platformLabel || 'mạng xã hội'} cho tiệm. Khi kết nối, em sẽ tự động đăng bài và trả lời comment giúp anh/chị — anh/chị chỉ cần tập trung phục vụ khách thôi. Kết nối ngay nha?`
      : `Let's connect ${data?.platformLabel || 'your social accounts'}. Once connected, we'll auto-publish posts and reply to comments on your behalf — so you can focus on your clients. Ready to connect?`,
    social_connect_meta: vi
      ? 'Kết nối Facebook & Instagram giúp em tự đăng bài và trả lời comment cho tiệm. Anh/chị chỉ cần bấm nút kết nối — mọi thứ sẽ tự động. Kết nối nha?'
      : 'Connecting Facebook & Instagram lets us auto-publish posts and reply to comments for you — so you can focus on your clients. Hit the connect button to get started!',
    social_connect_google_business: vi
      ? 'Kết nối Google Business giúp khách mới dễ tìm tiệm và em sẽ quản lý đánh giá giúp anh/chị. Kết nối nha?'
      : 'Connecting Google Business helps new customers find you and lets us manage your reviews. Ready to connect?',
    social_connect_tiktok: vi
      ? 'Kết nối TikTok giúp em đăng video ngắn để thu hút khách mới. Kết nối nha?'
      : 'Connecting TikTok lets us post short videos to reach new clients. Want to connect?',
    social_connect_x: vi
      ? 'Kết nối X (Twitter) giúp em chia sẻ tin tức tiệm cho người theo dõi. Kết nối nha?'
      : 'Connecting X lets us share updates with your followers. Want to connect?',
    social_connect_saved: vi
      ? `Tuyệt vời! Đã kết nối ${data?.connected?.join(', ') || ''}. Tiếp theo em muốn kết nối ${data?.nextPlatform || ''} nha?`
      : `Awesome! ${data?.connected?.join(', ') || ''} connected. Next up — want to connect ${data?.nextPlatform || ''}?`,
    social_connect_done: vi
      ? 'Dạ xong rồi! Tất cả mạng xã hội đã được kết nối.'
      : "You're all set — all social platforms are connected!",
    social_connect_skip: vi
      ? (data?.connectedCount > 0
          ? `Dạ không sao. Anh/chị đã kết nối ${data.connectedCount} nền tảng rồi. Khi nào muốn thêm, cứ nói em nha.`
          : 'Dạ không sao. Khi nào sẵn sàng kết nối, cứ nói em nha.')
      : (data?.connectedCount > 0
          ? `No problem. You have ${data.connectedCount} platform${data.connectedCount > 1 ? 's' : ''} connected. Just let me know if you want to add more later.`
          : 'No problem. Just let me know when you want to connect your social accounts.'),

    // ── Description ──
    description_review: vi
      ? `Em viết mô tả cho tiệm nè: "${data?.description || ''}". Anh/chị muốn dùng luôn, viết lại, hay tự viết ạ?`
      : `Here's a description: "${data?.description || ''}". Want to use it, rewrite it, or write your own?`,
    description_saved: vi
      ? 'Dạ em lưu mô tả tiệm rồi nha.'
      : 'Description saved.',
    ask_description_manual: vi
      ? 'Anh/chị viết mô tả cho tiệm giúp em nha.'
      : 'Go ahead and write a short description for your business.',
    description_max_rewrites: vi
      ? 'Em đã viết lại 2 lần rồi. Anh/chị tự viết giúp em nha.'
      : "I've rewritten it twice already. Go ahead and write your own.",
    description_already_set: vi
      ? 'Dạ tiệm đã có mô tả rồi nha.'
      : 'Your business already has a description.',

    // ── Testimonials ──
    testimonials_review: (() => {
      const intro = vi
        ? `Em tạo ${data?.count || 3} đánh giá mẫu nè:`
        : `I put together ${data?.count || 3} testimonials for you to review:`;
      const outro = vi
        ? 'Anh/chị muốn dùng luôn, viết lại, hay tự thêm ạ?'
        : 'Want to keep these, rewrite them, or add your own?';
      return data?.preview ? `${intro}\n\n${data.preview}\n\n${outro}` : `${intro} ${outro}`;
    })(),
    testimonials_saved: vi
      ? 'Dạ em lưu đánh giá rồi nha.'
      : 'Testimonials saved.',
    testimonials_manual: vi
      ? 'Anh/chị viết đánh giá từ khách giúp em nha.'
      : 'Go ahead and write a customer testimonial.',
    testimonials_max_rewrites: vi
      ? 'Em đã viết lại 2 lần rồi. Anh/chị tự viết giúp em nha.'
      : "I've rewritten them twice. Go ahead and add your own.",
    testimonials_already_set: vi
      ? 'Dạ tiệm đã có đánh giá rồi nha.'
      : 'Testimonials are already set up.',

    // ── Logo ──
    ask_logo: vi
      ? 'Anh/chị muốn thêm logo cho tiệm không ạ?'
      : 'Want to upload your business logo?',
    logo_awaiting: vi
      ? 'Gửi hình logo cho em nha.'
      : 'Send me your logo image.',
    logo_saved: vi
      ? 'Dạ em lưu logo rồi nha.'
      : 'Logo saved.',
    logo_already_set: vi
      ? 'Dạ tiệm đã có logo rồi nha.'
      : 'Your logo is already set.',

    // ── Registration ──
    ask_registration: vi
      ? 'Anh/chị có giấy đăng ký kinh doanh muốn upload không ạ?'
      : 'Want to upload your business registration certificate?',
    registration_awaiting: vi
      ? 'Gửi hình hoặc PDF giấy đăng ký giúp em nha.'
      : 'Send me the registration certificate image or PDF.',
    registration_saved: vi
      ? 'Dạ em lưu giấy đăng ký rồi nha.'
      : 'Registration certificate saved.',
    registration_already_set: vi
      ? 'Dạ giấy đăng ký đã được upload rồi nha.'
      : 'Registration certificate is already uploaded.',

    // ── Rotation ──
    ask_rotation: vi
      ? 'Tiệm anh/chị có dùng hệ thống xoay vòng thợ không ạ? Em có thể thiết lập Chia-Turn để phân công thợ công bằng tự động.'
      : 'Does your salon use a technician rotation system? I can set up Chia-Turn to automatically assign technicians fairly.',
    rotation_enabled: vi
      ? 'Dạ em sẽ thiết lập Chia-Turn cho tiệm. Thợ của anh/chị làm cùng loại dịch vụ hay có chuyên môn riêng ạ?'
      : 'I\'ll set up Chia-Turn for you. Does everyone do the same services, or do some specialize?',
    rotation_skipped: vi
      ? 'Dạ không sao. Tiệm sẽ hoạt động ở chế độ thường. Anh/chị có thể bật Chia-Turn bất cứ lúc nào trong cài đặt nha.'
      : 'No problem. Your salon will operate in normal mode. You can enable Chia-Turn anytime from settings.',
    ask_rotation_clarify: vi
      ? 'Tiệm anh/chị có dùng hệ thống xoay vòng cho thợ không ạ? Trả lời "có" hoặc "không" giúp em nha.'
      : 'Does your salon use a rotation system for technicians? Just say "yes" or "no".',
    rotation_single_group_created: vi
      ? 'Dạ em tạo một nhóm xoay vòng với tất cả thợ và dịch vụ rồi. Thợ của anh/chị có cấp bậc khác nhau không ạ?'
      : 'One rotation group created with all your technicians. Do any technicians have different seniority levels?',
    rotation_category_groups_created: vi
      ? `Dạ em tạo ${data?.groupCount || ''} nhóm xoay vòng theo loại dịch vụ: ${data?.groupNames || ''}. Thợ có cấp bậc khác nhau không ạ?`
      : `Set up ${data?.groupCount || ''} rotation groups: ${data?.groupNames || ''}. Do any technicians have different seniority levels?`,
    rotation_groups_clarify: vi
      ? 'Mọi người trong tiệm làm cùng loại dịch vụ, hay có thợ chuyên môn riêng ạ? Ví dụ "tất cả làm chung" hoặc "có thợ nail và thợ tóc".'
      : 'Does everyone do the same services, or do some specialize? For example, "everyone does everything" or "we have nail techs and hair stylists."',
    rotation_weights_equal: vi
      ? 'Dạ tất cả thợ sẽ xoay vòng đều nhau. Em kích hoạt Chia-Turn cho tiệm nha?'
      : 'All technicians will rotate equally. Ready to activate Chia-Turn?',
    rotation_weights_configured: vi
      ? 'Dạ em thiết lập cấp bậc rồi: Senior 1.5x, Mid 1.0x, Junior 0.8x. Kích hoạt Chia-Turn luôn nha?'
      : 'Seniority weights set: Senior 1.5x, Mid 1.0x, Junior 0.8x. Ready to activate Chia-Turn?',
    rotation_weights_clarify: vi
      ? 'Tất cả thợ xoay vòng đều nhau, hay có cấp bậc khác nhau ạ? Nói "đều" hoặc "có cấp bậc" giúp em nha.'
      : 'Should all technicians rotate equally, or do some have different seniority? Say "equal" or "yes, different levels."',
    chia_turn_activated: vi
      ? 'Dạ Chia-Turn đã bật! Mỗi ngày thợ bấm "Start Work" để vào vòng xoay. Hệ thống sẽ tự phân công công bằng nha.'
      : 'Chia-Turn is active! Technicians tap "Start Work" each day to enter rotation. The system assigns turns fairly based on workload.',
    chia_turn_delayed: vi
      ? 'Dạ không sao. Anh/chị có thể bật Chia-Turn bất cứ lúc nào trong cài đặt nha.'
      : 'No worries. You can enable Chia-Turn anytime from your settings.',
    rotation_confirm_clarify: vi
      ? 'Anh/chị muốn kích hoạt Chia-Turn luôn không ạ? Nói "có" hoặc "chưa" giúp em nha.'
      : 'Would you like to activate Chia-Turn now? Just say "yes" or "not yet."',
    rotation_already_configured: vi
      ? 'Dạ em đã thiết lập xoay vòng rồi nha.'
      : 'Rotation settings are already configured.',

    // ── Shift Management ──
    shift_not_enabled: vi
      ? 'Dạ tiệm chưa bật Chia-Turn nên không có hệ thống xoay vòng ca. Anh/chị muốn em thiết lập không ạ?'
      : 'Chia-Turn isn\'t enabled yet, so there\'s no shift rotation to manage. Want me to set it up?',
    shift_list: (() => {
      const p = data?.present || [];
      const a = data?.absent || [];
      if (p.length === 0 && a.length === 0) {
        return vi ? 'Dạ tiệm chưa có thợ nào.' : 'No technicians found for your salon.';
      }
      if (p.length === 0) {
        return vi
          ? `Dạ hôm nay chưa có ai bấm vào làm. Thợ chưa tới: ${a.join(', ')}.`
          : `Nobody has started work yet today. Not here: ${a.join(', ')}.`;
      }
      const presentStr = p.join(', ');
      const absentStr = a.length > 0 ? (vi ? ` Chưa tới: ${a.join(', ')}.` : ` Not here yet: ${a.join(', ')}.`) : '';
      return vi
        ? `Dạ hôm nay có ${p.length} thợ đang làm: ${presentStr}.${absentStr}`
        : `${p.length} working today: ${presentStr}.${absentStr}`;
    })(),
    shift_started: vi
      ? `Dạ ${data?.name || 'thợ'} đã vào ca, sẵn sàng nhận lượt rồi nha.`
      : `${data?.name || 'Technician'} is clocked in and ready for rotation.`,
    shift_already_started: vi
      ? `Dạ ${data?.name || 'thợ'} đã bấm vào làm rồi.`
      : `${data?.name || 'Technician'} already started work today.`,
    shift_ended: vi
      ? `Dạ ${data?.name || 'thợ'} đã kết thúc ca, rời khỏi vòng xoay rồi nha.`
      : `${data?.name || 'Technician'} is clocked out and removed from rotation.`,
    shift_not_working: vi
      ? `Dạ ${data?.name || 'thợ'} chưa bấm vào làm hôm nay nên không có ca để kết thúc.`
      : `${data?.name || 'Technician'} hasn't started work today, so there's no shift to end.`,
    shift_tech_not_found: vi
      ? `Dạ em không tìm thấy thợ tên "${data?.name || ''}" trong tiệm. Anh/chị kiểm tra lại tên giúp em nha.`
      : `I couldn't find a technician named "${data?.name || ''}" at your salon. Could you double-check the name?`,
    shift_which_action: vi
      ? `${data?.name || 'Thợ'} vừa tới hay đã về ạ?`
      : `Did ${data?.name || 'the technician'} arrive or leave?`,
    shift_which_action_clarify: vi
      ? `Dạ anh/chị cho em biết ${data?.name || 'thợ'} "tới" hay "về" ạ?`
      : `Please let me know — did ${data?.name || 'they'} arrive or leave?`,
    shift_cancelled: vi
      ? 'Dạ em bỏ qua nha.'
      : 'No problem, cancelled.',
    shift_error: vi
      ? 'Dạ em gặp lỗi khi xử lý ca. Anh/chị thử lại nha.'
      : 'Something went wrong managing the shift. Please try again.',

    // ── Technician ──
    ask_technician: vi
      ? `Hiện tại lịch hẹn hiện dưới tên "${data?.businessName || 'tiệm'}". Anh/chị có thợ riêng muốn thêm không ạ?`
      : `Right now bookings show under "${data?.businessName || 'your salon'}". Do you have specific technicians to add?`,
    ask_technician_name: vi
      ? 'Tên thợ là gì ạ?'
      : "What's the technician's name?",
    technician_added_ask_more: vi
      ? `Dạ em thêm ${data?.name || 'thợ'} rồi. Còn ai nữa không ạ?`
      : `Added ${data?.name || 'the technician'}. Anyone else?`,
    technician_default_ok: vi
      ? `Dạ em hiểu. Lịch hẹn sẽ hiện dưới tên "${data?.businessName || 'tiệm'}" nha.`
      : `Got it. Bookings will show under "${data?.businessName || 'your salon'}".`,
    technician_done: vi
      ? 'Dạ em lưu hết thông tin thợ rồi nha.'
      : 'All technicians are set up.',

    // ── Intelligence Bridge — Status / Analytics / Tasks ──
    task_summary: vi
      ? `Dạ hiện tại có ${data?.count || 'vài'} việc cần xem. Anh/chị mở phần Tasks để xử lý nha.`
      : `You have ${data?.count || 'a few'} things to look at. Check the Tasks panel for details.`,
    no_tasks: vi
      ? 'Dạ hiện tại mọi thứ ổn, không có gì cần xử lý anh/chị.'
      : 'Everything looks clear right now. Nothing urgent.',
    analytics_handoff: vi
      ? 'Dạ để em mở phần phân tích cho anh/chị xem nha.'
      : 'Let me pull that up for you.',
    task_action_found: vi
      ? 'Dạ em tìm thấy rồi. Em mở cho anh/chị nha.'
      : 'Found it — opening that up for you.',
    task_action_general: vi
      ? 'Dạ em mở phần Tasks cho anh/chị nha.'
      : 'Let me open your tasks.',

    scanner_handoff: (() => {
      const labels = {
        morning_brief:        { en: "Pulling up today's overview.",           vi: 'Dạ em mở tổng quan hôm nay cho anh/chị nha.' },
        eod_report:           { en: "Here's your end-of-day report.",        vi: 'Dạ em mở báo cáo cuối ngày nha.' },
        schedule_gap:         { en: 'Checking for schedule gaps.',            vi: 'Dạ em kiểm tra lịch trống nha.' },
        no_show_alert:        { en: 'Checking for no-shows.',                vi: 'Dạ em kiểm tra khách vắng nha.' },
        review_reply_needed:  { en: 'Pulling up reviews that need a reply.', vi: 'Dạ em mở phần đánh giá cần trả lời nha.' },
        coupon_expiring:      { en: 'Checking your coupon status.',           vi: 'Dạ em kiểm tra khuyến mãi nha.' },
        rebook_opportunity:   { en: 'Finding clients due for rebooking.',     vi: 'Dạ em tìm khách cần đặt lại lịch nha.' },
        tech_utilization:     { en: 'Checking staff utilization.',            vi: 'Dạ em kiểm tra lịch làm việc của thợ nha.' },
        walkin_detected:      { en: 'Checking walk-in activity.',             vi: 'Dạ em kiểm tra khách vãng lai nha.' },
        marketing_opportunity:{ en: 'Finding marketing opportunities.',       vi: 'Dạ em tìm cơ hội quảng bá nha.' },
        pricing_optimizer:    { en: 'Analyzing your pricing.',                vi: 'Dạ em kiểm tra giá dịch vụ nha.' },
        demand_prediction:    { en: 'Pulling up the demand forecast.',        vi: 'Dạ em mở dự báo khách nha.' },
        revenue_pattern:      { en: 'Pulling up revenue trends.',             vi: 'Dạ em mở xu hướng doanh thu nha.' },
        staff_performance:    { en: 'Checking staff performance.',            vi: 'Dạ em kiểm tra hiệu suất thợ nha.' },
        social_calendar:      { en: 'Opening your content calendar.',         vi: 'Dạ em mở lịch nội dung nha.' },
        first_time_welcome:   { en: 'Checking for first-time clients.',       vi: 'Dạ em tìm khách mới nha.' },
        client_birthday:      { en: 'Checking for client birthdays.',         vi: 'Dạ em kiểm tra sinh nhật khách nha.' },
      };
      const l = labels[data?.scannerType];
      if (l) return vi ? l.vi : l.en;
      return vi ? 'Dạ em mở cho anh/chị nha.' : 'Let me pull that up for you.';
    })(),

    flow_paused: vi
      ? 'Dạ không sao. Em ở đây khi nào anh/chị cần nha.'
      : "No problem. I'll be here whenever you're ready.",

    error: vi
      ? 'Có lỗi xảy ra. Anh/chị thử lại giúp em nha.'
      : 'Something went wrong. Please try again.',
  };

  return fallbacks[action] || fallbacks.unknown;
}

function _enforceVietnamesePersona(text) {
  text = text.replace(/\btôi\b/gi, 'em');
  text = text.replace(/\bchúng tôi\b/gi, 'em');
  text = text.replace(/\bbạn\b/gi, 'anh/chị');
  text = text.replace(/\bhệ thống\b/gi, 'em');

  const daPattern = /\bDạ\b/gi;
  let daCount = 0;
  text = text.replace(daPattern, (match) => {
    daCount++;
    return daCount <= 1 ? match : '';
  });

  text = text.replace(/\s{2,}/g, ' ').trim();
  return text;
}

module.exports = { formatResponse, _getFallback };
