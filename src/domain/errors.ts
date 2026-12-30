export class AppError extends Error {
  code: string;
  status: number;
  extra?: Record<string, unknown>;
  constructor(code: string, message: string, status = 400, extra?: Record<string, unknown>) {
    super(message);
    this.code = code; this.status = status; this.extra = extra;
  }
}

export type Role = 'operador' | 'supervisor' | 'administrador';
export type Actor = { userId: number; role: Role; stationId: number | null; name?: string };

const rank: Record<Role, number> = { operador: 1, supervisor: 2, administrador: 3 };
export function requireRole(actor: Actor, min: Role) {
  if (rank[actor.role] < rank[min]) throw new AppError('SEM_PERMISSAO', `Ação permitida somente para ${min} ou superior.`, 403);
}
