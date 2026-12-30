// Uso:  node tools/dono-dos-tokens.ts status | ativar | desfazer
// ativar  : backup + importa tokens dos conectores e os direciona ao servidor local
// desfazer: devolve os tokens atuais aos arquivos dos conectores e remove o patch
import { config } from '../src/config.ts';
import { TokenBroker } from '../src/channels/broker.ts';
import { activate, deactivate, isOwner, isPatched, targets } from '../src/channels/owner.ts';

const cmd = process.argv[2] ?? 'status';
const broker = new TokenBroker(config.dataDir);
if (cmd === 'ativar') for (const l of activate(broker, `http://127.0.0.1:${config.port}`)) console.log('•', l);
else if (cmd === 'desfazer') for (const l of deactivate(broker)) console.log('•', l);
else {
  console.log('Checkout é responsável pelos tokens:', isOwner(broker) ? 'SIM' : 'não');
  for (const t of targets()) console.log(`  ${t.channel}: conector ${isPatched(t) ? 'usa o Checkout' : 'renova sozinho'}`);
  for (const a of broker.publicAccounts()) console.log(`  ${a.channel}/${a.name}: token até ${a.tokenValidUntil ?? '-'} ${a.lastError ? '(erro: ' + a.lastError + ')' : ''}`);
}
