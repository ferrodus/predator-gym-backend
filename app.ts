import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import { z, ZodError } from 'zod';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { type Db, one } from './db.js';
import { makeAuth, requireRole, type Principal } from './auth.js';
import { HttpError } from './errors.js';
import type { CoachAI, DoorController, PaymentProvider } from './services.js';

export interface AppDeps {
  db: Db;
  jwtSecret: string;
  platformAdminKey: string;
  door: DoorController;
  payments: PaymentProvider;
  coach: CoachAI;
  doorOpenSeconds?: number;
  logger?: boolean;
}

const DEVICE_SESSION_MIN = 15; // koliko dugo sprava pamti uparenog člana bez aktivnosti

export function buildApp(deps: AppDeps): FastifyInstance {
  const { db } = deps;
  const auth = makeAuth(deps.jwtSecret);
  const openSeconds = deps.doorOpenSeconds ?? 3;
  const app = Fastify({ logger: deps.logger ?? false });
  app.register(cors, { origin: true });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message, code: err.code });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'Neispravni podaci', details: err.issues });
    if ((err as any).code === '23505') return reply.status(409).send({ error: 'Zapis već postoji' });
    app.log.error(err);
    return reply.status(500).send({ error: 'Greška na poslužitelju' });
  });

  const me = (req: FastifyRequest): Promise<Principal> => auth.verify(req);
  const uuid = z.string().uuid();
  const idParam = (req: FastifyRequest) => uuid.parse((req.params as any).id);

  async function gymBySlug(slug: string) {
    const g = await one(db, 'SELECT * FROM gyms WHERE slug = $1', [slug]);
    if (!g) throw new HttpError(404, 'Teretana ne postoji');
    return g;
  }

  async function activeMembership(userId: string) {
    return one(db, `SELECT m.*, p.name AS plan_name FROM memberships m LEFT JOIN membership_plans p ON p.id = m.plan_id
                    WHERE m.user_id = $1 AND now() BETWEEN m.starts_at AND m.ends_at
                    ORDER BY m.ends_at DESC LIMIT 1`, [userId]);
  }

  async function membershipEnd(userId: string) {
    const r = await one<{ end: string | null }>(db, 'SELECT max(ends_at) AS end FROM memberships WHERE user_id = $1', [userId]);
    return r?.end ?? null;
  }

  // ───────────── Platforma (Ferrodus) – otvaranje nove teretane ─────────────
  app.post('/v1/platform/gyms', async (req, reply) => {
    if (req.headers['x-platform-key'] !== deps.platformAdminKey) throw new HttpError(403, 'Pristup odbijen');
    const body = z.object({
      slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
      name: z.string().min(2),
      accentColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      owner: z.object({ email: z.string().email(), password: z.string().min(8), fullName: z.string().min(2) }),
    }).parse(req.body);
    const out = await db.tx(async (t) => {
      const gym = (await t.query('INSERT INTO gyms(slug, name, accent_color) VALUES ($1,$2,COALESCE($3,\'#FF5A1F\')) RETURNING *',
        [body.slug, body.name, body.accentColor ?? null]))[0];
      const owner = (await t.query(`INSERT INTO users(gym_id, email, password_hash, full_name, role) VALUES ($1,$2,$3,$4,'owner') RETURNING id`,
        [gym.id, body.owner.email.toLowerCase(), await bcrypt.hash(body.owner.password, 10), body.owner.fullName]))[0];
      return { gymId: gym.id, ownerId: owner.id };
    });
    return reply.status(201).send(out);
  });

  // ───────────── Javno: konfiguracija i prijava ─────────────
  app.get('/v1/gyms/:slug/config', async (req) => {
    const g = await gymBySlug((req.params as any).slug);
    return { id: g.id, slug: g.slug, name: g.name, branding: { accentColor: g.accent_color, backgroundColor: g.bg_color }, timezone: g.timezone };
  });

  const credentials = z.object({ email: z.string().email(), password: z.string().min(8) });

  app.post('/v1/gyms/:slug/auth/register', async (req, reply) => {
    const g = await gymBySlug((req.params as any).slug);
    const body = credentials.extend({ fullName: z.string().min(2) }).parse(req.body);
    const u = await one(db, `INSERT INTO users(gym_id, email, password_hash, full_name) VALUES ($1,$2,$3,$4) RETURNING id, role`,
      [g.id, body.email.toLowerCase(), await bcrypt.hash(body.password, 10), body.fullName]);
    return reply.status(201).send({ token: await auth.sign({ userId: u.id, gymId: g.id, role: u.role }) });
  });

  app.post('/v1/gyms/:slug/auth/login', async (req) => {
    const g = await gymBySlug((req.params as any).slug);
    const body = credentials.parse(req.body);
    const u = await one(db, 'SELECT * FROM users WHERE gym_id = $1 AND email = $2', [g.id, body.email.toLowerCase()]);
    if (!u || !(await bcrypt.compare(body.password, u.password_hash))) throw new HttpError(401, 'Pogrešan e-mail ili lozinka');
    return { token: await auth.sign({ userId: u.id, gymId: g.id, role: u.role }) };
  });

  // ───────────── Profil ─────────────
  app.get('/v1/me', async (req) => {
    const p = await me(req);
    const u = await one(db, 'SELECT id, email, full_name, role FROM users WHERE id = $1', [p.userId]);
    const m = await activeMembership(p.userId);
    return {
      id: u.id, email: u.email, fullName: u.full_name, role: u.role,
      membership: m ? { active: true, plan: m.plan_name, endsAt: await membershipEnd(p.userId) } : { active: false, endsAt: null },
    };
  });

  // ───────────── Treninzi i rezervacije ─────────────
  app.get('/v1/classes', async (req) => {
    const p = await me(req);
    const q = z.object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() }).parse(req.query);
    const from = q.from ?? new Date().toISOString();
    const to = q.to ?? new Date(Date.now() + 7 * 864e5).toISOString();
    const rows = await db.query(`
      SELECT c.*,
        (SELECT count(*)::int FROM bookings b WHERE b.class_id = c.id AND b.status = 'booked')   AS booked,
        (SELECT count(*)::int FROM bookings b WHERE b.class_id = c.id AND b.status = 'waitlist') AS waitlist,
        (SELECT b.status FROM bookings b WHERE b.class_id = c.id AND b.user_id = $2)             AS my_status
      FROM classes c WHERE c.gym_id = $1 AND c.starts_at BETWEEN $3 AND $4 ORDER BY c.starts_at`, [p.gymId, p.userId, from, to]);
    return rows.map((c) => ({
      id: c.id, name: c.name, coach: c.coach_name, startsAt: c.starts_at, durationMin: c.duration_min,
      capacity: c.capacity, spotsLeft: Math.max(0, c.capacity - c.booked), waitlist: c.waitlist,
      myStatus: c.my_status === 'cancelled' ? null : c.my_status,
    }));
  });

  app.post('/v1/classes/:id/book', async (req) => {
    const p = await me(req);
    const classId = idParam(req);
    if (!(await activeMembership(p.userId))) throw new HttpError(402, 'Članarina nije aktivna', 'MEMBERSHIP_INACTIVE');
    return db.tx(async (t) => {
      const c = (await t.query('SELECT * FROM classes WHERE id = $1 AND gym_id = $2 FOR UPDATE', [classId, p.gymId]))[0];
      if (!c) throw new HttpError(404, 'Trening ne postoji');
      if (new Date(c.starts_at) < new Date()) throw new HttpError(409, 'Trening je već počeo');
      const existing = (await t.query('SELECT status FROM bookings WHERE class_id = $1 AND user_id = $2', [classId, p.userId]))[0];
      if (existing && existing.status !== 'cancelled') return { status: existing.status };
      const booked = (await t.query(`SELECT count(*)::int AS n FROM bookings WHERE class_id = $1 AND status = 'booked'`, [classId]))[0].n;
      const status = booked < c.capacity ? 'booked' : 'waitlist';
      await t.query(`INSERT INTO bookings(class_id, user_id, status) VALUES ($1,$2,$3)
                     ON CONFLICT (class_id, user_id) DO UPDATE SET status = EXCLUDED.status, created_at = now()`, [classId, p.userId, status]);
      return { status };
    });
  });

  app.delete('/v1/classes/:id/book', async (req) => {
    const p = await me(req);
    const classId = idParam(req);
    return db.tx(async (t) => {
      const c = (await t.query('SELECT id FROM classes WHERE id = $1 AND gym_id = $2 FOR UPDATE', [classId, p.gymId]))[0];
      if (!c) throw new HttpError(404, 'Trening ne postoji');
      const prev = (await t.query('SELECT status FROM bookings WHERE class_id = $1 AND user_id = $2', [classId, p.userId]))[0];
      await t.query(`UPDATE bookings SET status = 'cancelled' WHERE class_id = $1 AND user_id = $2`, [classId, p.userId]);
      let promotedUserId: string | null = null;
      if (prev?.status === 'booked') {
        const next = (await t.query(`UPDATE bookings SET status = 'booked' WHERE id = (
            SELECT id FROM bookings WHERE class_id = $1 AND status = 'waitlist' ORDER BY created_at LIMIT 1) RETURNING user_id`, [classId]))[0];
        promotedUserId = next?.user_id ?? null; // TODO: push obavijest promoviranom članu
      }
      return { status: 'cancelled', promotedUserId };
    });
  });

  // ───────────── Ulaz i gužva ─────────────
  app.get('/v1/doors', async (req) => {
    const p = await me(req);
    return db.query('SELECT id, name FROM doors WHERE gym_id = $1 ORDER BY name', [p.gymId]);
  });

  app.post('/v1/doors/:id/open', async (req) => {
    const p = await me(req);
    const door = await one(db, 'SELECT * FROM doors WHERE id = $1 AND gym_id = $2', [idParam(req), p.gymId]);
    if (!door) throw new HttpError(404, 'Vrata ne postoje');
    if (p.role === 'member' && !(await activeMembership(p.userId))) throw new HttpError(402, 'Članarina nije aktivna', 'MEMBERSHIP_INACTIVE');
    await deps.door.open(door, openSeconds);
    await db.query('INSERT INTO checkins(gym_id, user_id, door_id) VALUES ($1,$2,$3)', [p.gymId, p.userId, door.id]);
    return { opened: true, seconds: openSeconds };
  });

  app.get('/v1/occupancy', async (req) => {
    const p = await me(req);
    const g = await one(db, 'SELECT timezone FROM gyms WHERE id = $1', [p.gymId]);
    const now = (await one(db, `SELECT count(DISTINCT user_id)::int AS n FROM checkins WHERE gym_id = $1 AND at > now() - interval '90 minutes'`, [p.gymId])).n;
    // prosjek ulazaka po satu za isti dan u tjednu u zadnjih 28 dana
    const rows = await db.query(`
      SELECT extract(hour FROM at AT TIME ZONE $2)::int AS h, count(*)::float / 4 AS avg
      FROM checkins
      WHERE gym_id = $1 AND at > now() - interval '28 days'
        AND extract(dow FROM at AT TIME ZONE $2) = extract(dow FROM now() AT TIME ZONE $2)
      GROUP BY 1`, [p.gymId, g.timezone]);
    const byHour = new Map(rows.map((r) => [r.h, r.avg]));
    const hours = Array.from({ length: 17 }, (_, i) => 6 + i).map((h) => ({ hour: h, avgCheckins: Math.round((byHour.get(h) ?? 0) * 10) / 10 }));
    const hasData = rows.length > 0;
    const quiet = hasData ? hours.reduce((a, b) => (b.avgCheckins < a.avgCheckins ? b : a)) : null;
    return { currentlyInGym: now, hours, quietestHour: quiet?.hour ?? null };
  });

  // ───────────── Članarine i plaćanje ─────────────
  app.get('/v1/membership-plans', async (req) => {
    const p = await me(req);
    const rows = await db.query('SELECT * FROM membership_plans WHERE gym_id = $1 AND active ORDER BY duration_days', [p.gymId]);
    return rows.map((r) => ({ id: r.id, name: r.name, durationDays: r.duration_days, priceCents: r.price_cents, currency: r.currency }));
  });

  app.post('/v1/payments/checkout', async (req, reply) => {
    const p = await me(req);
    const { planId } = z.object({ planId: uuid }).parse(req.body);
    const plan = await one(db, 'SELECT * FROM membership_plans WHERE id = $1 AND gym_id = $2 AND active', [planId, p.gymId]);
    if (!plan) throw new HttpError(404, 'Paket ne postoji');
    const pay = await one(db, `INSERT INTO payments(gym_id, user_id, plan_id, amount_cents, currency, provider) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [p.gymId, p.userId, plan.id, plan.price_cents, plan.currency, deps.payments.name]);
    const co = await deps.payments.createCheckout({ paymentId: pay.id, amountCents: plan.price_cents, currency: plan.currency, description: plan.name });
    await db.query('UPDATE payments SET provider_ref = $2 WHERE id = $1', [pay.id, co.providerRef]);
    return reply.status(201).send({ paymentId: pay.id, checkoutUrl: co.checkoutUrl });
  });

  /** Poziva se kad pružatelj plaćanja potvrdi uplatu (webhook). Idempotentno. */
  async function confirmPayment(paymentId: string) {
    return db.tx(async (t) => {
      const pay = (await t.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [paymentId]))[0];
      if (!pay) throw new HttpError(404, 'Uplata ne postoji');
      if (pay.status === 'paid') return { alreadyPaid: true };
      const plan = (await t.query('SELECT * FROM membership_plans WHERE id = $1', [pay.plan_id]))[0];
      const m = (await t.query(`
        INSERT INTO memberships(gym_id, user_id, plan_id, starts_at, ends_at, payment_id)
        SELECT $1, $2, $3, s, s + make_interval(days => $4), $5
        FROM (SELECT greatest(now(), coalesce(max(ends_at), now())) AS s FROM memberships WHERE user_id = $2) x
        RETURNING starts_at, ends_at`, [pay.gym_id, pay.user_id, plan.id, plan.duration_days, pay.id]))[0];
      await t.query(`UPDATE payments SET status = 'paid' WHERE id = $1`, [pay.id]);
      return { alreadyPaid: false, startsAt: m.starts_at, endsAt: m.ends_at };
    });
  }

  if (deps.payments.name === 'mock') {
    // Samo za razvoj: simulira uspješnu uplatu.
    app.post('/v1/payments/:id/mock-confirm', async (req) => confirmPayment(idParam(req)));
  }

  // ───────────── Plan i AI trener ─────────────
  const today = async (gymId: string) => (await one(db, `SELECT (now() AT TIME ZONE timezone)::date::text AS d FROM gyms WHERE id = $1`, [gymId])).d as string;

  app.get('/v1/plan/today', async (req) => {
    const p = await me(req);
    const d = await today(p.gymId);
    const plan = await one(db, 'SELECT * FROM daily_plans WHERE user_id = $1 AND day = $2', [p.userId, d]);
    return plan ? { day: d, title: plan.title, exercises: plan.exercises, nutrition: plan.nutrition, approved: !!plan.approved_by } : { day: d, plan: null };
  });

  app.put('/v1/members/:id/plans/:day', async (req) => {
    const p = await me(req);
    requireRole(p, 'coach', 'staff', 'owner');
    const userId = idParam(req);
    const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).parse((req.params as any).day);
    const body = z.object({
      title: z.string().min(1),
      exercises: z.array(z.object({ name: z.string(), sets: z.number().int().positive(), reps: z.number().int().positive(), weightKg: z.number().nonnegative().optional(), deviceModel: z.string().optional() })),
      nutrition: z.object({ proteinG: z.number().optional(), carbsG: z.number().optional(), fatG: z.number().optional(), notes: z.string().optional() }).default({}),
    }).parse(req.body);
    const member = await one(db, 'SELECT id FROM users WHERE id = $1 AND gym_id = $2', [userId, p.gymId]);
    if (!member) throw new HttpError(404, 'Član ne postoji');
    await db.query(`INSERT INTO daily_plans(gym_id, user_id, day, title, exercises, nutrition, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
                    ON CONFLICT (user_id, day) DO UPDATE SET title = EXCLUDED.title, exercises = EXCLUDED.exercises, nutrition = EXCLUDED.nutrition, approved_by = EXCLUDED.approved_by`,
      [p.gymId, userId, day, body.title, JSON.stringify(body.exercises), JSON.stringify(body.nutrition), p.userId]);
    return { saved: true };
  });

  app.post('/v1/coach/consent', async (req) => {
    const p = await me(req);
    await db.query('INSERT INTO health_consents(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [p.userId]);
    return { consent: true };
  });

  app.delete('/v1/coach/consent', async (req) => {
    const p = await me(req);
    await db.query('DELETE FROM health_consents WHERE user_id = $1', [p.userId]);
    await db.query('DELETE FROM coach_messages WHERE user_id = $1', [p.userId]);
    return { consent: false };
  });

  app.get('/v1/coach/messages', async (req) => {
    const p = await me(req);
    return db.query('SELECT role, text, created_at FROM coach_messages WHERE user_id = $1 ORDER BY created_at, id', [p.userId]);
  });

  app.post('/v1/coach/chat', async (req) => {
    const p = await me(req);
    const { text } = z.object({ text: z.string().trim().min(1).max(2000) }).parse(req.body);
    if (!(await one(db, 'SELECT 1 FROM health_consents WHERE user_id = $1', [p.userId])))
      throw new HttpError(403, 'Najprije prihvatite privolu za zdravstvene podatke', 'CONSENT_REQUIRED');
    const [u, g] = await Promise.all([
      one(db, 'SELECT full_name FROM users WHERE id = $1', [p.userId]),
      one(db, 'SELECT name FROM gyms WHERE id = $1', [p.gymId]),
    ]);
    const plan = await one(db, 'SELECT title, exercises FROM daily_plans WHERE user_id = $1 AND day = $2', [p.userId, await today(p.gymId)]);
    const recentSets = await db.query(`SELECT exercise, reps, weight_kg FROM exercise_sets WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`, [p.userId]);
    const history = await db.query(`SELECT role, text FROM (SELECT role, text, created_at FROM coach_messages WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10) x ORDER BY created_at`, [p.userId]);
    const r = await deps.coach.reply(text, { memberName: u.full_name, gymName: g.name, todayPlan: plan ?? null, recentSets, history });
    await db.query(`INSERT INTO coach_messages(gym_id, user_id, role, text, flagged) VALUES ($1,$2,'user',$3,$4)`, [p.gymId, p.userId, text, r.flagForCoach]);
    await db.query(`INSERT INTO coach_messages(gym_id, user_id, role, text) VALUES ($1,$2,'assistant',$3)`, [p.gymId, p.userId, r.text]);
    return { reply: r.text, coachNotified: r.flagForCoach };
  });

  // ───────────── Predator Connected sprave ─────────────
  app.post('/v1/devices/:id/pair', async (req) => {
    const p = await me(req);
    const dev = await one(db, 'SELECT * FROM devices WHERE id = $1 AND gym_id = $2', [idParam(req), p.gymId]);
    if (!dev) throw new HttpError(404, 'Sprava ne postoji');
    return db.tx(async (t) => {
      await t.query('UPDATE device_sessions SET ended_at = now() WHERE ended_at IS NULL AND (device_id = $1 OR user_id = $2)', [dev.id, p.userId]);
      const s = (await t.query('INSERT INTO device_sessions(device_id, user_id) VALUES ($1,$2) RETURNING id', [dev.id, p.userId]))[0];
      return { sessionId: s.id, device: { id: dev.id, name: dev.name, model: dev.model } };
    });
  });

  app.post('/v1/devices/:id/unpair', async (req) => {
    const p = await me(req);
    await db.query('UPDATE device_sessions SET ended_at = now() WHERE device_id = $1 AND user_id = $2 AND ended_at IS NULL', [idParam(req), p.userId]);
    return { paired: false };
  });

  // Poziva ga sama sprava (ugrađeni modul), autentikacija ključem sprave.
  app.post('/v1/device-api/sets', async (req, reply) => {
    const key = req.headers['x-device-key'];
    if (typeof key !== 'string') throw new HttpError(401, 'Nedostaje ključ sprave');
    const dev = await one(db, 'SELECT * FROM devices WHERE device_key = $1', [key]);
    if (!dev) throw new HttpError(401, 'Nepoznata sprava');
    const body = z.object({
      reps: z.number().int().min(0).max(500),
      weightKg: z.number().min(0).max(1000).optional(),
      romPct: z.number().min(0).max(150).optional(),
      tempo: z.string().max(20).optional(),
    }).parse(req.body);
    const s = await one(db, `UPDATE device_sessions SET last_seen = now()
                             WHERE device_id = $1 AND ended_at IS NULL AND last_seen > now() - make_interval(mins => $2)
                             RETURNING user_id`, [dev.id, DEVICE_SESSION_MIN]);
    if (!s) throw new HttpError(409, 'Nitko nije uparen sa spravom', 'NO_SESSION');
    const row = await one(db, `INSERT INTO exercise_sets(gym_id, user_id, device_id, exercise, reps, weight_kg, rom_pct, tempo, source)
                               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'device') RETURNING id`,
      [dev.gym_id, s.user_id, dev.id, dev.model, body.reps, body.weightKg ?? null, body.romPct ?? null, body.tempo ?? null]);
    return reply.status(201).send({ setId: row.id });
  });

  app.post('/v1/sets', async (req, reply) => {
    const p = await me(req);
    const body = z.object({ exercise: z.string().min(1), reps: z.number().int().min(0), weightKg: z.number().min(0).optional() }).parse(req.body);
    const row = await one(db, `INSERT INTO exercise_sets(gym_id, user_id, exercise, reps, weight_kg, source) VALUES ($1,$2,$3,$4,$5,'manual') RETURNING id`,
      [p.gymId, p.userId, body.exercise, body.reps, body.weightKg ?? null]);
    return reply.status(201).send({ setId: row.id });
  });

  app.get('/v1/sets', async (req) => {
    const p = await me(req);
    const rows = await db.query(`SELECT s.*, d.name AS device_name FROM exercise_sets s LEFT JOIN devices d ON d.id = s.device_id
                                 WHERE s.user_id = $1 ORDER BY s.created_at DESC LIMIT 200`, [p.userId]);
    return rows.map((r) => ({
      id: r.id, exercise: r.exercise, reps: r.reps, weightKg: r.weight_kg === null ? null : Number(r.weight_kg),
      romPct: r.rom_pct === null ? null : Number(r.rom_pct), tempo: r.tempo, source: r.source, device: r.device_name, at: r.created_at,
    }));
  });

  // ───────────── Administracija teretane (recepcija, treneri, vlasnik) ─────────────
  app.post('/v1/admin/classes', async (req, reply) => {
    const p = await me(req);
    requireRole(p, 'staff', 'owner', 'coach');
    const b = z.object({ name: z.string().min(1), coachName: z.string().default(''), startsAt: z.string().datetime({ offset: true }), durationMin: z.number().int().positive(), capacity: z.number().int().positive() }).parse(req.body);
    const c = await one(db, 'INSERT INTO classes(gym_id, name, coach_name, starts_at, duration_min, capacity) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [p.gymId, b.name, b.coachName, b.startsAt, b.durationMin, b.capacity]);
    return reply.status(201).send({ id: c.id });
  });

  app.post('/v1/admin/membership-plans', async (req, reply) => {
    const p = await me(req);
    requireRole(p, 'owner', 'staff');
    const b = z.object({ name: z.string().min(1), durationDays: z.number().int().positive(), priceCents: z.number().int().min(0), currency: z.string().length(3).default('EUR') }).parse(req.body);
    const r = await one(db, 'INSERT INTO membership_plans(gym_id, name, duration_days, price_cents, currency) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [p.gymId, b.name, b.durationDays, b.priceCents, b.currency]);
    return reply.status(201).send({ id: r.id });
  });

  app.post('/v1/admin/doors', async (req, reply) => {
    const p = await me(req);
    requireRole(p, 'owner');
    const b = z.object({ name: z.string().min(1), relayUrl: z.string().url().optional() }).parse(req.body);
    const r = await one(db, 'INSERT INTO doors(gym_id, name, relay_url) VALUES ($1,$2,$3) RETURNING id', [p.gymId, b.name, b.relayUrl ?? null]);
    return reply.status(201).send({ id: r.id });
  });

  app.post('/v1/admin/devices', async (req, reply) => {
    const p = await me(req);
    requireRole(p, 'owner');
    const b = z.object({ name: z.string().min(1), model: z.string().min(1) }).parse(req.body);
    const key = randomBytes(24).toString('base64url');
    const r = await one(db, 'INSERT INTO devices(gym_id, name, model, device_key) VALUES ($1,$2,$3,$4) RETURNING id', [p.gymId, b.name, b.model, key]);
    // ključ se prikazuje samo jednom – upisuje se u modul sprave
    return reply.status(201).send({ id: r.id, deviceKey: key });
  });

  app.post('/v1/admin/staff', async (req, reply) => {
    const p = await me(req);
    requireRole(p, 'owner');
    const b = credentials.extend({ fullName: z.string().min(2), role: z.enum(['coach', 'staff']) }).parse(req.body);
    const u = await one(db, 'INSERT INTO users(gym_id, email, password_hash, full_name, role) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [p.gymId, b.email.toLowerCase(), await bcrypt.hash(b.password, 10), b.fullName, b.role]);
    return reply.status(201).send({ id: u.id });
  });

  app.get('/v1/admin/members', async (req) => {
    const p = await me(req);
    requireRole(p, 'staff', 'owner', 'coach');
    return db.query(`SELECT u.id, u.full_name, u.email, u.role, (SELECT max(ends_at) FROM memberships m WHERE m.user_id = u.id) AS membership_ends,
                            (SELECT max(at) FROM checkins c WHERE c.user_id = u.id) AS last_visit
                     FROM users u WHERE u.gym_id = $1 ORDER BY u.full_name`, [p.gymId]);
  });

  app.get('/v1/admin/coach-flags', async (req) => {
    const p = await me(req);
    requireRole(p, 'coach', 'staff', 'owner');
    return db.query(`SELECT m.id, m.text, m.created_at, u.id AS user_id, u.full_name FROM coach_messages m JOIN users u ON u.id = m.user_id
                     WHERE m.gym_id = $1 AND m.flagged ORDER BY m.created_at DESC LIMIT 100`, [p.gymId]);
  });

  app.get('/health', async () => ({ ok: true }));

  return app;
}
