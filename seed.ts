import bcrypt from 'bcryptjs';
import { type Db, one } from './db.js';

/** Demo teretana za razvoj i prezentacije. Cijene su probne – teretana ih postavlja sama. */
export async function seedDemo(db: Db) {
  const exists = await one(db, `SELECT id FROM gyms WHERE slug = 'predator-demo'`);
  if (exists) return { seeded: false, gymSlug: 'predator-demo' };
  const pw = await bcrypt.hash('demo12345', 10);
  return db.tx(async (t) => {
    const g = (await t.query(`INSERT INTO gyms(slug, name) VALUES ('predator-demo','Predator Gym Demo') RETURNING id`))[0];
    const q = (sql: string, p: unknown[]) => t.query(sql, p);
    await q(`INSERT INTO users(gym_id,email,password_hash,full_name,role) VALUES
      ($1,'vlasnik@demo.hr',$2,'Vlasnik Demo','owner'),
      ($1,'trener@demo.hr',$2,'Trener Demo','coach'),
      ($1,'clan@demo.hr',$2,'Član Demo','member')`, [g.id, pw]);
    await q(`INSERT INTO membership_plans(gym_id,name,duration_days,price_cents) VALUES
      ($1,'Mjesečna',30,4000),($1,'3 mjeseca',90,10500),($1,'Godišnja',365,36000)`, [g.id]);
    await q(`INSERT INTO doors(gym_id,name) VALUES ($1,'Glavni ulaz')`, [g.id]);
    await q(`INSERT INTO devices(gym_id,name,model,device_key) VALUES ($1,'Hack Squat #1','Predator Hack Squat','demo-device-key-hack-squat')`, [g.id]);
    const defs: [string, string, number, number, number][] = [
      ['Snaga – cijelo tijelo', 'Marko', 7, 45, 12], ['Core & mobilnost', 'Ana', 12, 30, 10],
      ['Powerlifting tehnika', 'Vedran', 18, 60, 8], ['HIIT', 'Ana', 19, 45, 15],
    ];
    for (let d = 1; d <= 7; d++) {
      for (const [name, coach, h, dur, cap] of defs) {
        await q(`INSERT INTO classes(gym_id,name,coach_name,starts_at,duration_min,capacity)
                 VALUES ($1,$2,$3, (date_trunc('day', now() AT TIME ZONE 'Europe/Zagreb') + make_interval(days => $4, hours => $5)) AT TIME ZONE 'Europe/Zagreb', $6, $7)`,
          [g.id, name, coach, d, h, dur, cap]);
      }
    }
    return { seeded: true, gymSlug: 'predator-demo', logins: ['vlasnik@demo.hr', 'trener@demo.hr', 'clan@demo.hr'], password: 'demo12345' };
  });
}
