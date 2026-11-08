/**
 * Vanjske usluge iza sučelja, da se mogu zamijeniti bez diranja API-ja:
 *  - DoorController: otvaranje vrata (HTTP relej, npr. Shelly/ESP32)
 *  - PaymentProvider: naplata članarine (mock sada; Stripe/CorvusPay adapter kasnije)
 *  - CoachAI: AI trener (Anthropic API ako je ključ postavljen, inače jednostavna pravila)
 */

export interface DoorController {
  open(door: { id: string; relay_url: string | null }, seconds: number): Promise<void>;
}

export const httpRelayDoor: DoorController = {
  async open(door, seconds) {
    if (!door.relay_url) return; // nema hardvera – samo bilježimo ulaz
    const res = await fetch(door.relay_url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'open', seconds }),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`Relej vrata vratio ${res.status}`);
  },
};

export interface PaymentProvider {
  name: string;
  /** Vraća URL na koji aplikacija šalje korisnika da plati. */
  createCheckout(p: { paymentId: string; amountCents: number; currency: string; description: string }): Promise<{ checkoutUrl: string; providerRef: string }>;
}

export function mockPayments(publicUrl: string): PaymentProvider {
  return {
    name: 'mock',
    async createCheckout(p) {
      return { checkoutUrl: `${publicUrl}/mock-pay/${p.paymentId}`, providerRef: `mock_${p.paymentId}` };
    },
  };
}

export interface CoachContext {
  memberName: string;
  gymName: string;
  todayPlan: { title: string; exercises: unknown[] } | null;
  recentSets: { exercise: string; reps: number; weight_kg: string | null }[];
  history: { role: string; text: string }[];
}

export interface CoachReply { text: string; flagForCoach: boolean }

export interface CoachAI {
  reply(question: string, ctx: CoachContext): Promise<CoachReply>;
}

const PAIN = /\b(bol|boli|bole|ozljed|ozlijed|uganu|istegn|trn|vrtoglav|pain|hurt|injur)/i;

const SYSTEM_PROMPT = (ctx: CoachContext) => `Ti si AI asistent trenera u teretani "${ctx.gymName}". Razgovaraš s članom (${ctx.memberName}) na hrvatskom, kratko i konkretno (najviše 4 rečenice).
Pomažeš s tehnikom, planom treninga i općim savjetima o prehrani. Ne postavljaš dijagnoze.
Ako član spominje bol, ozljedu ili zdravstveni problem: savjetuj da prekine vježbu koja boli, predloži sigurniju zamjenu i reci da se javi liječniku ili fizioterapeutu; trener će biti obaviješten.
Današnji plan: ${ctx.todayPlan ? JSON.stringify(ctx.todayPlan) : 'nije postavljen'}.
Nedavne serije: ${JSON.stringify(ctx.recentSets)}.`;

export function anthropicCoach(apiKey: string, model: string): CoachAI {
  return {
    async reply(question, ctx) {
      const messages = [...ctx.history.slice(-10), { role: 'user', text: question }]
        .filter((m) => m.role === 'user' || m.role === 'assistant')
        .map((m) => ({ role: m.role, content: m.text }));
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model, max_tokens: 400, system: SYSTEM_PROMPT(ctx), messages }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`AI usluga vratila ${res.status}`);
      const data: any = await res.json();
      const text = (data.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
      return { text: text || 'Trenutno ne mogu odgovoriti, pokušaj ponovno.', flagForCoach: PAIN.test(question) };
    },
  };
}

/** Bez API ključa: sigurni, predvidljivi odgovori (za razvoj i testove). */
export const ruleBasedCoach: CoachAI = {
  async reply(question, ctx) {
    if (PAIN.test(question)) {
      return {
        text: 'Prekini vježbu koja izaziva bol i za danas je zamijeni lakšom varijantom ili smanji opseg pokreta. Obavijestio sam tvog trenera da pogleda. Ako bol potraje, javi se liječniku ili fizioterapeutu.',
        flagForCoach: true,
      };
    }
    if (/prehran|jest|jelo|protein|kalor/i.test(question)) {
      return { text: 'Drži se ciljeva iz plana prehrane za danas. Ako trebaš konkretnu zamjenu za neki obrok, napiši što imaš pri ruci.', flagForCoach: false };
    }
    const plan = ctx.todayPlan ? `Danas je na rasporedu: ${ctx.todayPlan.title}.` : 'Za danas još nemaš plan – trener će ga uskoro postaviti.';
    return { text: `${plan} Pitaj me za tehniku bilo koje vježbe ili zamjenu ako je sprava zauzeta.`, flagForCoach: false };
  },
};
