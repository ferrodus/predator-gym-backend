import { SignJWT, jwtVerify } from 'jose';
import type { FastifyRequest } from 'fastify';
import { HttpError } from './errors.js';

export type Role = 'member' | 'coach' | 'staff' | 'owner';
export interface Principal { userId: string; gymId: string; role: Role }

export function makeAuth(secret: string) {
  const key = new TextEncoder().encode(secret);
  return {
    async sign(p: Principal) {
      return new SignJWT({ gym: p.gymId, role: p.role })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject(p.userId)
        .setIssuedAt()
        .setExpirationTime('30d')
        .sign(key);
    },
    async verify(req: FastifyRequest): Promise<Principal> {
      const h = req.headers.authorization;
      if (!h?.startsWith('Bearer ')) throw new HttpError(401, 'Potrebna prijava');
      try {
        const { payload } = await jwtVerify(h.slice(7), key);
        return { userId: payload.sub as string, gymId: payload.gym as string, role: payload.role as Role };
      } catch {
        throw new HttpError(401, 'Prijava je istekla, prijavite se ponovno');
      }
    },
  };
}

export function requireRole(p: Principal, ...roles: Role[]) {
  if (!roles.includes(p.role)) throw new HttpError(403, 'Nemate ovlasti za ovu radnju');
}
