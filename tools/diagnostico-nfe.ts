// Diagnóstico (só leitura) da emissão de NF-e: migrações, emitentes, lojas e últimas notas/erros.
// Rode FORA do Claude (PowerShell normal), na pasta ezoo-checkout: node tools/diagnostico-nfe.ts
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
const dir = join(process.env.LOCALAPPDATA!, 'ezoo-checkout', 'data');
const file = ['ezoo-marketplaces.db', 'ezoo-checkout.db'].map(f => join(dir, f)).find(f => {
  if (!existsSync(f)) return false;
  try { return !!new DatabaseSync(f, { readOnly: true }).prepare("SELECT 1 FROM sqlite_master WHERE name='nfe_documents'").get(); } catch { return false; }
});
if (!file) { console.log('Banco com NF-e não encontrado em', dir); process.exit(0); }
console.log('banco:', file);
const db = new DatabaseSync(file, { readOnly: true });
const q = (sql: string, ...a: any[]) => { try { return db.prepare(sql).all(...a) as any[]; } catch (e: any) { console.log('  (consulta falhou:', e.message + ')'); return []; } };
console.log('\n== Últimas migrações ==');
for (const m of q('SELECT name, applied_at FROM schema_migrations ORDER BY name DESC LIMIT 4')) console.log(' ', m.name, m.applied_at);
console.log('\n== Emitentes ==');
for (const e of q('SELECT * FROM nfe_emitters')) console.log(' ', e.id, e.razao, '| ativo', e.active, '| ambiente', e.ambiente === 1 ? 'PRODUÇÃO' : 'homologação',
  '| certificado', e.cert_file ? 'sim' : 'NÃO', 'validade', e.cert_validade, '| regra: natOp', e.nat_op ?? '—', 'CFOP', e.cfop_dentro ?? '—', '/', e.cfop_fora ?? '—', 'CSOSN', e.csosn ?? '—');
console.log('\n== Lojas e emissão ==');
for (const s of q(`SELECT s.platform, s.name, f.emitter_id, f.emissao_ativa, f.intermed_cnpj FROM shops s LEFT JOIN shop_fiscal f ON f.shop_id = s.id ORDER BY s.platform`))
  console.log(' ', s.platform, '|', s.name, '| emitente', s.emitter_id ?? 'NENHUM', '| emissão', s.emissao_ativa ? 'ativa' : 'DESLIGADA', '| intermed', s.intermed_cnpj ?? '—');
console.log('\n== Últimas 15 notas ==');
for (const n of q(`SELECT n.id, n.created_at, n.status, n.cstat, n.motivo, n.ambiente, n.numero, o.platform, o.order_number FROM nfe_documents n LEFT JOIN orders o ON o.id = n.order_id ORDER BY n.id DESC LIMIT 15`))
  console.log(' ', n.created_at, '|', n.platform, n.order_number, '| nº', n.numero, n.ambiente === 1 ? 'prod' : 'homol', '|', n.status, n.cstat ?? '', String(n.motivo ?? '').slice(0, 200));
console.log('\n== Últimos eventos de NF-e na auditoria ==');
for (const a of q(`SELECT at, action, entity_id, details FROM audit_events WHERE action LIKE 'nfe%' ORDER BY id DESC LIMIT 15`))
  console.log(' ', a.at, a.action, a.entity_id ?? '', String(a.details ?? '').slice(0, 250));
