const prisma = require('../../../../config/database');
const aiService = require('../../../../services/ai/aiService');

const MAX_REWRITES = 2;

async function handle(session, message, analysis) {
  const snap = session.businessSnapshot;
  const subStep = session.state.subStep;

  if (!snap.name || !snap.categoryId) {
    return {
      responseTpl: { action: 'needs_profile', data: {} },
      stateUpdates: { returnToIntent: 'SETUP_DESCRIPTION', phase: 'IDLE' },
    };
  }

  // Already has a description and not in flow
  if (session.flags.descriptionSet && !subStep?.startsWith('description:')) {
    return {
      responseTpl: { action: 'description_already_set', data: {} },
      stateUpdates: { phase: 'IDLE', activeIntent: null },
    };
  }

  // Entry: generate description
  if (!subStep || subStep === 'description:entry') {
    const desc = await _generate(snap, null, null, session.businessId);
    if (desc) {
      return {
        responseTpl: { action: 'description_review', data: { description: desc } },
        stateUpdates: { activeIntent: 'SETUP_DESCRIPTION', subStep: 'description:review', phase: 'AWAITING_RESPONSE', awaitingField: 'descriptionChoice', awaitingType: 'text' },
        collectionUpdates: { descriptionDraft: { text: desc, rewriteCount: 0 } },
      };
    }
    // AI failed, ask them to write their own
    return {
      responseTpl: { action: 'ask_description_manual', data: {} },
      stateUpdates: { activeIntent: 'SETUP_DESCRIPTION', subStep: 'description:manual', phase: 'AWAITING_RESPONSE', awaitingField: 'description', awaitingType: 'text' },
    };
  }

  // Reviewing generated description — use LLM to classify user response
  if (subStep === 'description:review') {
    const draft = session.collection.descriptionDraft || { rewriteCount: 0 };
    const msg = message.trim();
    const classification = await _classifyReviewResponse(msg, draft.text, session.businessId);

    if (classification.intent === 'accept') {
      await _save(session.businessId, draft?.text);
      return {
        responseTpl: { action: 'description_saved', data: {} },
        stateUpdates: { subStep: 'description:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { descriptionSet: true },
        snapshotUpdates: { description: draft?.text },
        collectionUpdates: { descriptionDraft: null },
      };
    }

    if (classification.intent === 'skip') {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'description:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }

    if (classification.intent === 'own') {
      const ownText = classification.description || msg;
      await _save(session.businessId, ownText);
      return {
        responseTpl: { action: 'description_saved', data: {} },
        stateUpdates: { subStep: 'description:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { descriptionSet: true },
        snapshotUpdates: { description: ownText },
        collectionUpdates: { descriptionDraft: null },
      };
    }

    // intent === 'rewrite' — regenerate with user's feedback
    if (draft.rewriteCount >= MAX_REWRITES) {
      return {
        responseTpl: { action: 'description_max_rewrites', data: {} },
        stateUpdates: { subStep: 'description:manual', phase: 'AWAITING_RESPONSE', awaitingField: 'description', awaitingType: 'text' },
      };
    }
    const desc = await _generate(snap, draft.text, classification.feedback || msg, session.businessId);
    if (desc) {
      return {
        responseTpl: { action: 'description_review', data: { description: desc } },
        stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'descriptionChoice', awaitingType: 'text' },
        collectionUpdates: { descriptionDraft: { text: desc, rewriteCount: draft.rewriteCount + 1 } },
      };
    }

    return {
      responseTpl: { action: 'description_review', data: { description: draft.text } },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'descriptionChoice', awaitingType: 'text' },
    };
  }

  // Manual entry
  if (subStep === 'description:manual') {
    if (analysis.isAnsweringQuestion && message.trim().length > 10) {
      await _save(session.businessId, message.trim());
      return {
        responseTpl: { action: 'description_saved', data: {} },
        stateUpdates: { subStep: 'description:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
        flagUpdates: { descriptionSet: true },
        snapshotUpdates: { description: message.trim() },
      };
    }
    if (analysis.skipped) {
      return {
        responseTpl: { action: 'chitchat', data: {} },
        stateUpdates: { subStep: 'description:done', phase: 'IDLE', activeIntent: null, awaitingField: null, awaitingType: null },
      };
    }
    return {
      responseTpl: { action: 'ask_description_manual', data: {} },
      stateUpdates: { phase: 'AWAITING_RESPONSE', awaitingField: 'description', awaitingType: 'text' },
    };
  }

  return {
    responseTpl: { action: 'ask_description_manual', data: {} },
    stateUpdates: { activeIntent: 'SETUP_DESCRIPTION', subStep: 'description:manual', phase: 'AWAITING_RESPONSE', awaitingField: 'description', awaitingType: 'text' },
  };
}

async function _classifyReviewResponse(userMessage, currentDraft, businessId) {
  const systemPrompt = `You classify a business owner's response to a proposed description.
The owner was shown this description and asked: "Want to use it, rewrite it, or write your own?"

Classify their response as ONE of:
- "accept": they approve/want to keep the description (yes, looks good, use it, perfect, keep it, etc.)
- "rewrite": they want modifications (make it shorter, more casual, change the tone, rewrite, try again, another version, etc.)
- "own": they are providing their own complete description text to use instead
- "skip": they want to skip/do later (maybe later, skip, not now, etc.)

Return ONLY valid JSON: {"intent":"accept|rewrite|own|skip","feedback":"their rewrite instructions if intent is rewrite, else null","description":"the description text if intent is own, else null"}`;

  const userPrompt = `Current description: "${currentDraft}"\nOwner's response: "${userMessage}"`;

  try {
    const result = await aiService.generateTextWithSystem(systemPrompt, userPrompt, {
      model: 'sonnet', maxTokens: 150, temperature: 0.1,
      context: { businessId, feature: 'APPHUB_SETUP_DESC' },
    });
    if (result.success && result.data?.response) {
      let text = result.data.response.trim();
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start !== -1 && end > start) text = text.slice(start, end + 1);
      return JSON.parse(text);
    }
  } catch (err) {
    console.error('[AppHub:SetupDescription] Classification failed:', err.message);
  }
  return { intent: 'rewrite', feedback: userMessage };
}

async function _generate(snap, previousDraft, feedback, businessId) {
  let prompt;
  if (previousDraft && feedback) {
    prompt = `Here is the current description for a ${snap.subcategoryName || snap.categoryName || 'salon'} called "${snap.name}":\n"${previousDraft}"\n\nThe owner wants changes: "${feedback}"\n\nRewrite the description following their instructions. Keep it 2-3 sentences, under 300 characters. Output ONLY the new description text, no quotes.`;
  } else {
    prompt = `Write a short business description (2-3 sentences, under 300 characters) for a ${snap.subcategoryName || snap.categoryName || 'salon'} called "${snap.name}".\nMake it warm, professional, and SEO-friendly. Mention the type of services briefly. Do not use quotes around the description.`;
  }

  try {
    const result = await aiService.generateTextWithSystem(
      'You write concise, SEO-optimized business descriptions for small businesses. Output ONLY the description text, nothing else.',
      prompt,
      { model: 'sonnet', maxTokens: 200, temperature: 0.7, context: { businessId, feature: 'APPHUB_SETUP_DESC' } },
    );
    if (result.success && result.data?.response) {
      return result.data.response.trim().replace(/^["']|["']$/g, '');
    }
  } catch (err) {
    console.error('[AppHub:SetupDescription] AI generation failed:', err.message);
  }
  return null;
}

async function _save(businessId, description) {
  if (!businessId || !description) return;
  try {
    await prisma.new_business.update({ where: { id: Number(businessId) }, data: { description } });
  } catch (err) {
    console.error('[AppHub:SetupDescription] DB update failed:', err.message);
  }
}

module.exports = { handle };
