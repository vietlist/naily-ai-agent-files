const { redis } = require('../../../config/redis');
const prisma = require('../../../config/database');
const setupProgress = require('./setupProgress.service');

const SESSION_PREFIX = 'apphub_session:';
const SESSION_TTL = 7 * 24 * 60 * 60; // 7 days

function createDefaultSession(userId, businessId) {
  return {
    userId,
    businessId,
    state: {
      phase: 'IDLE',
      activeIntent: null,
      subStep: null,
      previousSubStep: null,
      awaitingField: null,
      awaitingType: null,
      language: 'en',
      turnCount: 0,
      pausedFlow: null,
      returnToIntent: null,
    },
    flags: {
      hasGreeted: false,
      profileStarted: false,
      profileComplete: false,
      servicesExist: false,
      servicesPredefinedUsed: false,
      hoursSet: false,
      googleSuggested: false,
      retentionDiscussed: false,
      slowDaysDiscussed: false,
      couponCreated: false,
      walkinSet: false,
      emailSet: false,
      addressSet: false,
      operatingSinceSet: false,
      descriptionSet: false,
      lastMinuteBookingSet: false,
      socialSet: false,
      testimonialsGenerated: false,
      registrationUploaded: false,
      logoUploaded: false,
      defaultTechnicianCreated: false,
    },
    businessSnapshot: {
      name: null,
      categoryId: null,
      subcategoryId: null,
      categoryName: null,
      subcategoryName: null,
      description: null,
      email: null,
      address: null,
      phone: null,
      operatingHours: null,
      serviceCount: 0,
      logoUrl: null,
      websiteUrl: null,
      acceptsWalkIns: false,
      descriptionRewriteCount: 0,
      socialConnections: null,
    },
    collection: {
      tempServiceDraft: null,
      tempCouponDraft: null,
      slowDaysDraft: null,
      descriptionDraft: null,
      testimonialsDraft: null,
    },
    priorContext: null,
    messages: [],
    createdAt: new Date().toISOString(),
    lastActivity: new Date().toISOString(),
  };
}

class SessionManager {
  _key(userId) {
    return `${SESSION_PREFIX}${userId}`;
  }

  async load(userId, businessId) {
    try {
      const raw = await redis.get(this._key(userId));
      if (raw) {
        const session = JSON.parse(raw);
        session.lastActivity = new Date().toISOString();
        // Backfill new flags/snapshot keys for sessions created before expansion
        const defaults = createDefaultSession(userId, businessId);
        for (const k of Object.keys(defaults.flags)) {
          if (session.flags[k] === undefined) session.flags[k] = defaults.flags[k];
        }
        for (const k of Object.keys(defaults.businessSnapshot)) {
          if (session.businessSnapshot[k] === undefined) session.businessSnapshot[k] = defaults.businessSnapshot[k];
        }
        if (!session.collection) session.collection = {};
        for (const k of Object.keys(defaults.collection)) {
          if (session.collection[k] === undefined) session.collection[k] = defaults.collection[k];
        }
        if (session.priorContext === undefined) session.priorContext = null;

        // Always sync persisted flags so cached sessions stay current
        if (businessId) {
          try {
            const persisted = await setupProgress.loadFlags(businessId);
            for (const [key, val] of Object.entries(persisted)) {
              if (val === true) session.flags[key] = true;
            }
          } catch {}
        }

        return session;
      }
    } catch (err) {
      console.error('[AppHub:Session] Failed to load session from Redis:', err.message);
    }
    return this._createAndHydrate(userId, businessId);
  }

  async save(session) {
    try {
      session.lastActivity = new Date().toISOString();
      await redis.setex(
        this._key(session.userId),
        SESSION_TTL,
        JSON.stringify(session),
      );
      return true;
    } catch (err) {
      console.error('[AppHub:Session] Failed to save session:', err.message);
      return false;
    }
  }

  async clear(userId) {
    try {
      await redis.del(this._key(userId));
      return true;
    } catch (err) {
      console.error('[AppHub:Session] Failed to clear session:', err.message);
      return false;
    }
  }

  mergeUpdates(session, { stateUpdates, flagUpdates, snapshotUpdates, collectionUpdates } = {}) {
    if (stateUpdates) Object.assign(session.state, stateUpdates);
    if (flagUpdates) Object.assign(session.flags, flagUpdates);
    if (snapshotUpdates) Object.assign(session.businessSnapshot, snapshotUpdates);
    if (collectionUpdates) Object.assign(session.collection, collectionUpdates);
    return session;
  }

  addMessage(session, role, content) {
    session.messages.push({ role, content, ts: new Date().toISOString() });
    if (session.messages.length > 20) {
      session.messages = session.messages.slice(-20);
    }
  }

  async _createAndHydrate(userId, businessId) {
    const session = createDefaultSession(userId, businessId);
    if (!businessId) return session;

    try {
      const biz = await prisma.new_business.findUnique({
        where: { id: Number(businessId) },
        select: {
          name: true,
          category_id: true,
          subcategory_id: true,
          category_name: true,
          subcategory_name: true,
          description: true,
          email: true,
          address: true,
          phone_number: true,
          operating_hours: true,
          logo_url: true,
          website_url: true,
          accepts_walk_ins: true,
          allows_last_minute_booking: true,
          last_minute_booking_hours: true,
          start_date: true,
          facebook: true,
          instagram: true,
          tiktok: true,
          linkedin: true,
          twitter: true,
          w9_form_url: true,
          social_connections: true,
          latitude: true,
          longitude: true,
          custom_services: { select: { id: true }, where: { is_active: true } },
          technicians: { select: { id: true }, where: { status: 'active' } },
          testimonials: { select: { id: true } },
          coupons: { select: { id: true }, where: { status: 'active' } },
        },
      });

      if (biz) {
        const isConfigured = !!(biz.category_id);

        session.businessSnapshot = {
          name: isConfigured ? (biz.name || null) : null,
          categoryId: biz.category_id || null,
          subcategoryId: biz.subcategory_id || null,
          categoryName: biz.category_name || null,
          subcategoryName: biz.subcategory_name || null,
          description: biz.description || null,
          email: biz.email || null,
          address: biz.address || null,
          phone: biz.phone_number || null,
          operatingHours: biz.operating_hours || null,
          serviceCount: biz.custom_services?.length || 0,
          logoUrl: biz.logo_url || null,
          websiteUrl: biz.website_url || null,
          acceptsWalkIns: !!biz.accepts_walk_ins,
          descriptionRewriteCount: 0,
          socialConnections: biz.social_connections || null,
        };

        session.flags.profileStarted = isConfigured;
        session.flags.profileComplete = !!(isConfigured && biz.name);
        session.flags.servicesExist = (biz.custom_services?.length || 0) > 0;
        session.flags.hoursSet = !!biz.operating_hours;
        session.flags.emailSet = !!biz.email;
        session.flags.addressSet = !!(biz.address && biz.latitude);
        session.flags.walkinSet = biz.accepts_walk_ins === true;
        session.flags.descriptionSet = !!biz.description;
        session.flags.logoUploaded = !!biz.logo_url;
        session.flags.registrationUploaded = !!biz.w9_form_url;
        session.flags.operatingSinceSet = !!biz.start_date;
        session.flags.lastMinuteBookingSet = biz.allows_last_minute_booking === true;
        session.flags.socialSet = (() => {
          const sc = biz.social_connections;
          if (sc && (sc.meta?.connected || sc.google_business?.connected || sc.tiktok?.connected || sc.x?.connected)) return true;
          return !!(biz.facebook || biz.instagram || biz.tiktok || biz.website_url);
        })();
        session.flags.defaultTechnicianCreated = (biz.technicians?.length || 0) > 0;
        session.flags.testimonialsGenerated = (biz.testimonials?.length || 0) > 0;
        session.flags.couponCreated = (biz.coupons?.length || 0) > 0;
        session.flags.retentionDiscussed = (biz.coupons?.length || 0) > 0;
        session.flags.slowDaysDiscussed = (biz.coupons?.length || 0) > 0;

        // Merge persisted Naily flags — these override DB-inferred values
        // because they track what the user actually configured through chat
        const persisted = await setupProgress.loadFlags(businessId);
        for (const [key, val] of Object.entries(persisted)) {
          if (val === true) session.flags[key] = true;
        }
      }
    } catch (err) {
      console.error('[AppHub:Session] Failed to hydrate business snapshot:', err.message);
    }

    return session;
  }
}

module.exports = new SessionManager();
