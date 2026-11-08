-- Predator Gym platforma – shema baze (PostgreSQL)
-- Jedna baza za sve teretane; svaki redak nosi gym_id (multi-tenant).

CREATE TABLE IF NOT EXISTS gyms (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text UNIQUE NOT NULL,
  name          text NOT NULL,
  accent_color  text NOT NULL DEFAULT '#FF5A1F',
  bg_color      text NOT NULL DEFAULT '#0E0E10',
  timezone      text NOT NULL DEFAULT 'Europe/Zagreb',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id         uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  email          text NOT NULL,
  password_hash  text NOT NULL,
  full_name      text NOT NULL,
  role           text NOT NULL DEFAULT 'member' CHECK (role IN ('member','coach','staff','owner')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gym_id, email)
);

CREATE TABLE IF NOT EXISTS membership_plans (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id         uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  name           text NOT NULL,
  duration_days  int  NOT NULL CHECK (duration_days > 0),
  price_cents    int  NOT NULL CHECK (price_cents >= 0),
  currency       text NOT NULL DEFAULT 'EUR',
  active         boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS memberships (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id      uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id     uuid REFERENCES membership_plans(id),
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  payment_id  uuid
);
CREATE INDEX IF NOT EXISTS memberships_user_idx ON memberships(user_id, ends_at);

CREATE TABLE IF NOT EXISTS payments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id        uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id       uuid NOT NULL REFERENCES membership_plans(id),
  amount_cents  int  NOT NULL,
  currency      text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
  provider      text NOT NULL,
  provider_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS classes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id        uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  name          text NOT NULL,
  coach_name    text NOT NULL DEFAULT '',
  starts_at     timestamptz NOT NULL,
  duration_min  int NOT NULL CHECK (duration_min > 0),
  capacity      int NOT NULL CHECK (capacity > 0)
);
CREATE INDEX IF NOT EXISTS classes_gym_time_idx ON classes(gym_id, starts_at);

CREATE TABLE IF NOT EXISTS bookings (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id    uuid NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status      text NOT NULL CHECK (status IN ('booked','waitlist','cancelled')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (class_id, user_id)
);

CREATE TABLE IF NOT EXISTS doors (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id     uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  name       text NOT NULL,
  relay_url  text  -- HTTP adresa kontrolera vrata (npr. Shelly / ESP32 relej); NULL = samo zapis
);

CREATE TABLE IF NOT EXISTS checkins (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id   uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  door_id  uuid REFERENCES doors(id),
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS checkins_gym_at_idx ON checkins(gym_id, at);

-- Predator Connected sprave
CREATE TABLE IF NOT EXISTS devices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id      uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  name        text NOT NULL,
  model       text NOT NULL,
  device_key  text UNIQUE NOT NULL
);

CREATE TABLE IF NOT EXISTS device_sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id   uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz
);

CREATE TABLE IF NOT EXISTS exercise_sets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id      uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id   uuid REFERENCES devices(id),
  exercise    text NOT NULL,
  reps        int NOT NULL CHECK (reps >= 0),
  weight_kg   numeric(6,2),
  rom_pct     numeric(5,2),
  tempo       text,
  source      text NOT NULL CHECK (source IN ('device','manual')),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sets_user_idx ON exercise_sets(user_id, created_at);

-- Plan treninga i prehrane (AI prijedlog, trener odobrava)
CREATE TABLE IF NOT EXISTS daily_plans (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id       uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day          date NOT NULL,
  title        text NOT NULL,
  exercises    jsonb NOT NULL DEFAULT '[]',
  nutrition    jsonb NOT NULL DEFAULT '{}',
  approved_by  uuid REFERENCES users(id),
  UNIQUE (user_id, day)
);

CREATE TABLE IF NOT EXISTS health_consents (
  user_id      uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  accepted_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coach_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gym_id      uuid NOT NULL REFERENCES gyms(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('user','assistant','coach')),
  text        text NOT NULL,
  flagged     boolean NOT NULL DEFAULT false, -- AI je označio da trener treba pogledati
  created_at  timestamptz NOT NULL DEFAULT now()
);
