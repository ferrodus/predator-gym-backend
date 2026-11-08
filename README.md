# Predator Gym – backend

Jedan poslužitelj za više teretana. Svaka teretana ima svoje članove, treninge, članarine, vrata i Predator Connected sprave, a podaci teretana su strogo odvojeni.

## Pokretanje (lokalno)

```bash
npm install
npm run dev        # pokreće server na :3000 s demo teretanom "predator-demo"
npm test           # 22 automatska testa
```

Za lokalni rad ne treba instalirati bazu: koristi se ugrađeni PostgreSQL (PGlite), a podaci se spremaju u `./data`.
Demo prijave su `clan@demo.hr`, `trener@demo.hr` i `vlasnik@demo.hr`, sve s lozinkom `demo12345`.

## Postavke (varijable okruženja)

| Varijabla | Značenje |
|---|---|
| `DATABASE_URL` | PostgreSQL za produkciju (npr. Supabase, Neon, vlastiti server). Bez nje se koristi PGlite. |
| `JWT_SECRET` | Tajni ključ za prijave. **Obavezan u produkciji.** |
| `PLATFORM_ADMIN_KEY` | Ključ kojim Ferrodus otvara nove teretane. **Obavezan u produkciji.** |
| `ANTHROPIC_API_KEY` | Uključuje pravog AI trenera. Bez njega rade jednostavni ugrađeni odgovori. |
| `ANTHROPIC_MODEL` | Model AI trenera (zadano `claude-sonnet-5-5`). |
| `PUBLIC_URL` | Javna adresa servera. |
| `SEED_DEMO=1` | Stvara demo teretanu. |

## Što API radi

| Područje | Rute |
|---|---|
| Platforma | `POST /v1/platform/gyms`: nova teretana i njen vlasnik (zaglavlje `x-platform-key`) |
| Prijava | `GET /v1/gyms/:slug/config` (ime i boje za aplikaciju), `POST …/auth/register`, `POST …/auth/login` |
| Profil | `GET /v1/me`: podaci i stanje članarine |
| Treninzi | `GET /v1/classes`, `POST /v1/classes/:id/book` (rezervacija ili lista čekanja), `DELETE …/book` (otkaz, prvi s liste čekanja automatski dobiva mjesto) |
| Ulaz | `GET /v1/doors`, `POST /v1/doors/:id/open` (samo s aktivnom članarinom), `GET /v1/occupancy` (gužva sada, po satima i najmirniji sat) |
| Članarine | `GET /v1/membership-plans`, `POST /v1/payments/checkout`. Nova uplata produljuje članarinu od datuma isteka postojeće. |
| AI trener | `GET /v1/plan/today`, `POST/DELETE /v1/coach/consent`, `POST /v1/coach/chat`, `GET /v1/coach/messages`. Kad član spomene bol ili ozljedu, trener dobiva obavijest. |
| Sprave | `POST /v1/devices/:id/pair` (član prisloni mobitel), `POST /v1/device-api/sets` (sprava šalje seriju, zaglavlje `x-device-key`), `GET/POST /v1/sets` |
| Administracija | `/v1/admin/classes`, `membership-plans`, `doors`, `devices`, `staff`, `members`, `coach-flags` |

Uloge: `member` (član), `coach` (trener), `staff` (recepcija), `owner` (vlasnik teretane).

## Što je još simulirano

- **Plaćanje**: trenutno radi `mock` (`POST /v1/payments/:id/mock-confirm`). Sljedeći korak je adapter za Stripe ili CorvusPay u `src/services.ts`. API se pritom ne mijenja.
- **Vrata**: ako vrata imaju `relayUrl`, server šalje `POST {action:"open", seconds:3}` na kontroler (npr. Shelly ili ESP32 relej). Bez toga se ulaz samo bilježi.
- **Push obavijesti**: nisu još spojene. U kodu je označeno mjesto (`TODO`) za obavijest članu koji dobije mjesto s liste čekanja.

## Struktura

```
src/schema.sql   tablice baze
src/db.ts        spajanje na PostgreSQL ili PGlite, transakcije
src/app.ts       sve API rute
src/services.ts  vrata, plaćanje, AI trener (zamjenjivi adapteri)
src/auth.ts      prijava (JWT) i uloge
src/seed.ts      demo teretana
test/            automatski testovi
```
