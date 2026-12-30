// Consulta Cadastro de contribuinte (CadConsultaCadastro4) direto na SEFAZ, com o certificado A1 da empresa.
// Serviço oficial e só de leitura: devolve IE, razão social, endereço com código IBGE e regime de apuração.
// Feito à parte da @treeunfe/nfe porque ela não tem o endereço de SP.
import { request } from 'node:https';
import { rootCertificates } from 'node:tls';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.ts';

/** Endereços de PRODUÇÃO (consulta de cadastro não emite nada; produção traz o cadastro real).
 *  SP: lista oficial do portal da SEFAZ-SP (URL WEBSERVICES). */
export const CAD_URLS: Record<string, string> = {
  SP: 'https://nfe.fazenda.sp.gov.br/ws/cadconsultacadastro4.asmx',
};

export type Cadastro = {
  cnpj: string; ie: string | null; razao: string | null; fantasia: string | null; regime: string | null; situacao: string | null; cnae: string | null;
  lgr: string | null; nro: string | null; cpl: string | null; bairro: string | null; cmun: number | null; xmun: string | null; cep: string | null; uf: string;
};

/** Certificados das ACs ICP-Brasil que vêm com a biblioteca (o servidor da SEFAZ usa cadeia ICP-Brasil). */
function icpBrasilCAs(): string[] {
  try {
    const dir = join(ROOT, 'node_modules', '@treeunfe', 'shared', 'resources', 'certs');
    return readdirSync(dir).map(f => {
      const b = readFileSync(join(dir, f));
      const t = b.toString('latin1');
      return t.includes('BEGIN CERTIFICATE') ? t : `-----BEGIN CERTIFICATE-----\n${b.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`;
    });
  } catch { return []; }
}

export function consCadEnvelope(uf: string, cnpj: string) {
  return '<?xml version="1.0" encoding="utf-8"?><soap12:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap12="http://www.w3.org/2003/05/soap-envelope">'
    + '<soap12:Body><nfeDadosMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/CadConsultaCadastro4">'
    + `<ConsCad xmlns="http://www.portalfiscal.inf.br/nfe" versao="2.00"><infCons><xServ>CONS-CAD</xServ><UF>${uf}</UF><CNPJ>${cnpj}</CNPJ></infCons></ConsCad>`
    + '</nfeDadosMsg></soap12:Body></soap12:Envelope>';
}

const tag = (xml: string, t: string) => { const m = xml.match(new RegExp(`<(?:\\w+:)?${t}>([^<]*)</(?:\\w+:)?${t}>`)); return m ? decode(m[1].trim()) : null; };
const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Lê o retorno retConsCad. Se houver vários estabelecimentos/IEs, prefere a IE habilitada (cSit = 1). */
export function parseRetConsCad(xml: string, uf: string, cnpj: string): { cStat: string | null; xMotivo: string | null; cadastro: Cadastro | null } {
  const cStat = tag(xml, 'cStat'); const xMotivo = tag(xml, 'xMotivo');
  const blocks = xml.match(/<(?:\w+:)?infCad>[\s\S]*?<\/(?:\w+:)?infCad>/g) ?? [];
  const pick = blocks.find(b => tag(b, 'cSit') === '1') ?? blocks[0];
  if (!pick) return { cStat, xMotivo, cadastro: null };
  const ender = pick.match(/<(?:\w+:)?ender>[\s\S]*?<\/(?:\w+:)?ender>/)?.[0] ?? '';
  const cmun = tag(ender, 'cMun');
  return {
    cStat, xMotivo,
    cadastro: {
      cnpj: tag(pick, 'CNPJ') ?? cnpj, ie: tag(pick, 'IE'), razao: tag(pick, 'xNome'), fantasia: tag(pick, 'xFant'),
      regime: tag(pick, 'xRegApur'), situacao: tag(pick, 'cSit'), cnae: tag(pick, 'CNAE'),
      lgr: tag(ender, 'xLgr'), nro: tag(ender, 'nro'), cpl: tag(ender, 'xCpl'), bairro: tag(ender, 'xBairro'),
      cmun: cmun ? Number(cmun) : null, xmun: tag(ender, 'xMun'), cep: tag(ender, 'CEP'), uf: tag(pick, 'UF') ?? uf,
    },
  };
}

/** Faz a consulta com TLS mútuo (certificado A1 da empresa). */
export function consultaCadastro(uf: string, cnpj: string, pfx: Buffer, senha: string, timeoutMs = 30_000): Promise<ReturnType<typeof parseRetConsCad>> {
  const url = CAD_URLS[uf];
  if (!url) return Promise.reject(new Error(`Consulta de cadastro direta ainda não configurada para ${uf}.`));
  const body = consCadEnvelope(uf, cnpj);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: 'POST', pfx, passphrase: senha, ca: [...rootCertificates, ...icpBrasilCAs()], timeout: timeoutMs,
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8; action="http://www.portalfiscal.inf.br/nfe/wsdl/CadConsultaCadastro4/consultaCadastro"', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const xml = Buffer.concat(chunks).toString('utf8');
        if ((res.statusCode ?? 0) >= 400 && !xml.includes('retConsCad')) return reject(new Error(`SEFAZ-${uf} HTTP ${res.statusCode}: ${xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)}`));
        resolve(parseRetConsCad(xml, uf, cnpj));
      });
    });
    req.on('timeout', () => req.destroy(new Error(`SEFAZ-${uf} não respondeu em ${timeoutMs / 1000}s.`)));
    req.on('error', reject);
    req.end(body);
  });
}
