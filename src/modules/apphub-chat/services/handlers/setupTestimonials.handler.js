const prisma = require('../../../../config/database');
const aiService = require('../../../../services/ai/aiService');

const MAX_REWRITES = 2;

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;

  if (!snap.name || !snap.categoryId) {
    return {
      responseTpl: { action: 'needs_profile', data: {} },
      stateUpdates: { returnToIntent: 'SETUP_TESTIMONIALS', phase: 'IDLE' },
    };
  }

  if (session.flags.testimonialsGenerated && !subStep?.startsWith('testimonials:')) {
    return {
      responseTpl: { action: 'testimonials_already_set', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  // Entry: generate testimonials
  if (!subStep || subStep === 'testimonials:entry') {
    const testimonials = await _generate(snap, null, session.businessId);
    if (testimonials?.length > 0) {
      const preview = testimonials.map((t, i) => `${i + 1}. "${t.content}" — ${t.full_name} (${t.rating} stars)`).join('\n');
      return {
        responseTpl: { action: 'testimonials_review', data: { preview, count: testimonials.length } },
        stateUpdates: { activeIntent: 'SETUP_TESTIMONIALS', subStep: 'testimonials:review', phase: 'AWAITING_RESPONSE', awaitingField: 'testimonialChoice', awaitingType: 'text' },
        collectionUpdates: { testimonialsDraft: { items: testimonials, rewriteCount: 0 } },
      };
    }
    return {
      responseTpl: { action: 'testimonials_manual', data: {} },
      stateUpdates: { activeIntent: 'SETUP_TESTIMONIALS', subStep: 'testimonials:manual', phase: 'AWAITING_RESPONSE', awaitingField: 'testimonial', awaitingType: 'text' },
    };
  }

  if (subStep === 'testimonials:review') {
    const draft = session.collection.testimonialsDraft || { rewriteCount: 0 };
    const msg = message.trim();
    const classification = await _classifyReviewResponse(msg, draft.items, session.businessId);

    if (classification.intent === 'accept') {
      await _saveAll(session.businessId, draft?.items || []);
      return {
        responseTpl: { action: 'testimonials_saved', data: { count: draft?.items?.length || 0 } },
        stateUpdates: { subStep: 'testimonials:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { testimonialsGenerated: true },
        collectionUpdates: { testimonialsDraft: null },
      };
    }

    if (classification.intent === 'skip') {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'testimonials:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }

    if (classification.intent === 'own') {
      const testimonial = _buildManualTestimonial(classification.testimonial || msg, snap);
      await _saveAll(session.businessId, [testimonial]);
      return {
        responseTpl: { action: 'testimonials_saved', data: { count: 1 } },
        stateUpdates: { subStep: 'testimonials:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { testimonialsGenerated: true },
        collectionUpdates: { testimonialsDraft: null },
      };
    }

    // intent === 'rewrite'
    if (draft.rewriteCount >= MAX_REWRITES) {
      return {
        responseTpl: { action: 'testimonials_max_rewrites', data: {} },
        stateUpdates: { subStep: 'testimonials:manual', phase: 'AWAITING_RESPONSE', awaitingField: 'testimonial', awaitingType: 'text' },
      };
    }
    const testimonials = await _generate(snap, classification.feedback || msg, session.businessId);
    if (testimonials?.length > 0) {
      const preview = testimonials.map((t, i) => `${i + 1}. "${t.content}" — ${t.full_name} (${t.rating} stars)`).join('\n');
      return {
        responseTpl: { action: 'testimonials_review', data: { preview, count: testimonials.length } },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'testimonialChoice', awaitingType: 'text' },
        collectionUpdates: { testimonialsDraft: { items: testimonials, rewriteCount: draft.rewriteCount + 1 } },
      };
    }

    const existingPreview = (draft.items || []).map((t, i) => `${i + 1}. "${t.content}" — ${t.full_name} (${t.rating} stars)`).join('\n');
    return {
      responseTpl: { action: 'testimonials_review', data: { preview: existingPreview, count: draft.items?.length || 0 } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'testimonialChoice', awaitingType: 'text' },
    };
  }

  // Manual entry
  if (subStep === 'testimonials:manual') {
    if (analysis.isAnsweringQuestion && message.trim().length > 10) {
      const testimonial = _buildManualTestimonial(message.trim(), snap);
      await _saveAll(session.businessId, [testimonial]);
      return {
        responseTpl: { action: 'testimonials_saved', data: { count: 1 } },
        stateUpdates: { subStep: 'testimonials:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { testimonialsGenerated: true },
        collectionUpdates: { testimonialsDraft: null },
      };
    }
    if (analysis.skipped) {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'testimonials:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
    return {
      responseTpl: { action: 'testimonials_manual', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'testimonial', awaitingType: 'text' },
    };
  }

  return {
    responseTpl: { action: 'testimonials_manual', data: {} },
    stateUpdates: { activeIntent: 'SETUP_TESTIMONIALS', subStep: 'testimonials:manual', phase: 'AWAITING_RESPONSE', awaitingField: 'testimonial', awaitingType: 'text' },
  };
}

async function _classifyReviewResponse(userMessage, currentItems, businessId) {
  const preview = (currentItems || []).map((t, i) => `${i + 1}. "${t.content}" — ${t.full_name}`).join('\n');
  const systemPrompt = `You classify a business owner's response to proposed testimonials.
The owner was shown testimonials and asked: "Want to keep these, rewrite them, or add your own?"

Classify their response as ONE of:
- "accept": they approve/want to keep the testimonials (yes, looks good, keep them, perfect, use these, etc.)
- "rewrite": they want different testimonials or modifications (rewrite, make them shorter, more realistic, different names, try again, etc.)
- "own": they are providing their own testimonial text to use instead
- "skip": they want to skip/do later (maybe later, skip, not now, etc.)

Return ONLY valid JSON: {"intent":"accept|rewrite|own|skip","feedback":"rewrite instructions if intent is rewrite, else null","testimonial":"the testimonial text if intent is own, else null"}`;

  const userPrompt = `Current testimonials:\n${preview}\n\nOwner's response: "${userMessage}"`;

  try {
    const result = await aiService.generateTextWithSystem(systemPrompt, userPrompt, {
      model: 'sonnet', maxTokens: 150, temperature: 0.1,
      context: { businessId, feature: 'APPHUB_SETUP_TESTIMONIAL' },
    });
    if (result.success && result.data?.response) {
      let text = result.data.response.trim();
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start !== -1 && end > start) text = text.slice(start, end + 1);
      return JSON.parse(text);
    }
  } catch (err) {
    console.error('[AppHub:SetupTestimonials] Classification failed:', err.message);
  }
  return { intent: 'rewrite', feedback: userMessage };
}

async function _generate(snap, feedback, businessId) {
  const businessType = snap.subcategoryName || snap.categoryName || 'salon';
  let prompt;
  if (feedback) {
    prompt = `Generate 3 realistic customer testimonials for a ${businessType} called "${snap.name}".
The owner wants: "${feedback}"
Each testimonial should have: full_name (realistic American or Vietnamese-American name), rating (4 or 5), content (1-2 sentences, max 150 chars, natural sounding).
Follow the owner's instructions for tone/style. Return ONLY a JSON array: [{"full_name":"...","rating":5,"content":"..."},...]`;
  } else {
    prompt = `Generate 3 realistic customer testimonials for a ${businessType} called "${snap.name}".
Each testimonial should have: full_name (realistic American or Vietnamese-American name), rating (4 or 5), content (1-2 sentences, max 150 chars, natural sounding).
Return ONLY a JSON array: [{"full_name":"...","rating":5,"content":"..."},...]`;
  }

  try {
    const result = await aiService.generateTextWithSystem(
      'You generate realistic customer testimonials. Output ONLY valid JSON array, no markdown.',
      prompt,
      { model: 'sonnet', maxTokens: 500, temperature: 0.8, context: { businessId, feature: 'APPHUB_SETUP_TESTIMONIAL' } },
    );
    if (result.success && result.data?.response) {
      let text = result.data.response.trim();
      const start = text.indexOf('[');
      const end = text.lastIndexOf(']');
      if (start !== -1 && end > start) text = text.slice(start, end + 1);
      const items = JSON.parse(text);
      return items.map(t => ({
        full_name: t.full_name || 'Happy Customer',
        rating: Math.min(5, Math.max(1, t.rating || 5)),
        content: (t.content || '').slice(0, 150),
      }));
    }
  } catch (err) {
    console.error('[AppHub:SetupTestimonials] AI generation failed:', err.message);
  }
  return null;
}

function _buildManualTestimonial(text, snap) {
  return {
    full_name: 'Happy Customer',
    rating: 5,
    content: text.slice(0, 150),
  };
}

async function _saveAll(businessId, testimonials) {
  if (!businessId || !testimonials?.length) return;
  try {
    const data = testimonials.map(t => ({
      business_id: Number(businessId),
      title: `Review by ${t.full_name}`,
      full_name: t.full_name,
      email: `${t.full_name.replace(/\s+/g, '.').toLowerCase()}@review.placeholder`,
      content: t.content,
      rating: t.rating,
    }));
    await prisma.business_testimonial.createMany({ data });
  } catch (err) {
    console.error('[AppHub:SetupTestimonials] DB save failed:', err.message);
  }
}

module.exports = { handle };
