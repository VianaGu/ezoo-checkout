// Ativa/desfaz o modo de responsabilidade pelos tokens nos conectores (Mercado Livre e Shopee).
// Sempre faz backup antes de alterar. O patch fica entre marcadores e pode ser removido sem rastro.
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { TokenBroker, CONNECTOR_PATHS } from './broker.ts';

const BEGIN = '# >>> EZOO-BROKER';
const END = '# <<< EZOO-BROKER';

type Target = { channel: 'mercadolivre' | 'shopee'; dir: string; client: string; tokens: string; config: string; errClass: string; classLine: string; methodLine: string };
export function targets(paths = CONNECTOR_PATHS): Target[] {
  return [
    { channel: 'mercadolivre', ...paths.mercadolivre, errClass: 'MLErro', classLine: 'class ML:', methodLine: '    def conta(self, nome: str, forcar_renovacao: bool = False) -> dict:' },
    { channel: 'shopee', ...paths.shopee, errClass: 'ShopeeErro', classLine: 'class Shopee:', methodLine: '    def _loja(self, nome: str, forcar_renovacao: bool = False) -> dict:' },
  ];
}

function helper(t: Target, brokerJsonPath: string) {
  return `${BEGIN} (Checkout renova os tokens; para desfazer: node tools/dono-dos-tokens.ts desfazer)
def _token_ezoo(canal, nome, forcar):
    import json as _json
    arq = Path(r"${brokerJsonPath}")
    if not arq.exists():
        return None
    b = _json.loads(arq.read_text(encoding="utf-8"))
    try:
        r = httpx.get(b["url"].rstrip("/") + "/api/broker/token",
                      params={"canal": canal, "conta": nome, "forcar": 1 if forcar else 0, "cliente": "claude-mcp"},
                      headers={"X-Broker-Key": b["key"]}, timeout=40)
    except httpx.HTTPError:
        raise ${t.errClass}("O Checkout esta desligado, e e ele quem renova os tokens. Abra o atalho 'Checkout' e tente de novo.")
    if r.status_code != 200:
        try:
            msg = r.json().get("message", r.text)
        except Exception:
            msg = r.text
        raise ${t.errClass}(f"Checkout nao entregou o token: {str(msg)[:300]}")
    return r.json()
${END}

`;
}
const callBlock = (channel: string) => `        ${BEGIN}\n        _t = _token_ezoo("${channel}", nome, forcar_renovacao)\n        if _t is not None:\n            return _t\n        ${END}\n`;

export function isPatched(t: Target) { const f = join(t.dir, t.client); return existsSync(f) && readFileSync(f, 'utf8').includes(BEGIN); }

export function unpatchSource(src: string) {
  const lines = src.split('\n'); const out: string[] = []; let skip = false;
  for (const l of lines) {
    if (l.includes(BEGIN)) { skip = true; continue; }
    if (l.includes(END)) { skip = false; continue; }
    if (!skip) out.push(l);
  }
  return out.join('\n').replace(/\n\n\n(?=class (ML|Shopee):)/, '\n\n');
}

export function patchSource(src: string, t: Target, brokerJsonPath: string) {
  if (src.includes(BEGIN)) src = unpatchSource(src);
  const nl = src.includes('\r\n') ? '\r\n' : '\n';
  const s = src.replace(/\r\n/g, '\n');
  if (!s.includes(t.classLine + '\n') || !s.includes(t.methodLine + '\n')) throw new Error(`Não reconheci a estrutura de ${t.client} (versão diferente?). Nada foi alterado.`);
  let out = s.replace(t.classLine + '\n', helper(t, brokerJsonPath) + t.classLine + '\n');
  out = out.replace(t.methodLine + '\n', t.methodLine + '\n' + callBlock(t.channel));
  return out.replace(/\n/g, nl);
}

export function activate(broker: TokenBroker, serverUrl: string, paths = CONNECTOR_PATHS) {
  if (isOwner(broker)) throw new Error('Este sistema já é o responsável pelos tokens. Ativar de novo reimportaria tokens antigos por cima dos novos.');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const report: string[] = [];
  // 1) Backup de tudo que será lido/alterado
  for (const t of targets(paths)) {
    if (!existsSync(join(t.dir, t.client))) { report.push(`${t.channel}: conector não encontrado em ${t.dir} (ignorado)`); continue; }
    const bdir = join(t.dir, `backup-antes-checkout-${stamp}`); mkdirSync(bdir, { recursive: true });
    for (const f of [t.client, t.tokens, t.config]) if (existsSync(join(t.dir, f))) copyFileSync(join(t.dir, f), join(bdir, f));
    report.push(`${t.channel}: backup em ${bdir}`);
  }
  // 2) Importa app + tokens (sem renovar)
  const imported = broker.importFromConnectors(paths);
  report.push(`importadas: ${imported.join(', ') || 'nenhuma'}`);
  // 3) Chave local do broker
  const bj = broker.ensureBrokerFile(serverUrl);
  // 4) Patch dos clientes
  for (const t of targets(paths)) {
    const f = join(t.dir, t.client); if (!existsSync(f)) continue;
    writeFileSync(f, patchSource(readFileSync(f, 'utf8'), t, broker.brokerFile()));
    report.push(`${t.channel}: ${t.client} agora pede o token ao Checkout (${bj.url})`);
  }
  broker.log(null, null, 'checkout', 'ativar_dono', true);
  return report;
}

export function deactivate(broker: TokenBroker, paths = CONNECTOR_PATHS) {
  const report: string[] = [];
  const { exported, skipped } = broker.exportToConnectors(paths);
  report.push(`tokens devolvidos aos arquivos: ${exported.join(', ') || 'nenhum'}`);
  if (skipped.length) report.push(`mantido o token que já estava no arquivo (o sistema não tinha token novo válido): ${skipped.join(', ')}`);
  for (const t of targets(paths)) {
    const f = join(t.dir, t.client); if (!existsSync(f)) continue;
    const src = readFileSync(f, 'utf8');
    if (src.includes(BEGIN)) { writeFileSync(f, unpatchSource(src)); report.push(`${t.channel}: ${t.client} voltou a renovar sozinho`); }
  }
  const bf = broker.brokerFile();
  if (existsSync(bf)) { renameSync(bf, bf + `.desativado-${Date.now()}`); report.push('chave do broker desativada'); }
  broker.log(null, null, 'checkout', 'desfazer_dono', true);
  return report;
}

/** O sistema só pode renovar tokens se estiver designado como responsável (broker.json ativo). */
export function isOwner(broker: TokenBroker) { return existsSync(broker.brokerFile()); }
