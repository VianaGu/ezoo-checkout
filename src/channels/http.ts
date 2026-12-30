// Cliente HTTP mínimo com timeout, retry com backoff (429/5xx) e logs sanitizados.
export class HttpError extends Error {
  status: number; body: unknown;
  constructor(status: number, message: string, body?: unknown) { super(message); this.status = status; this.body = body; }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** "fetch failed" do Node não diz o motivo; o motivo real (ECONNRESET, tempo esgotado, DNS…) vem em e.cause. */
/** Falha de rede (sem resposta da loja): quem chamou não sabe se o pedido chegou lá. */
export class NetworkError extends Error { name = 'NetworkError'; }

export function networkError(e: any, url: string): Error {
  if (e instanceof HttpError) return e;
  const c = e?.cause;
  const why = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'tempo esgotado'
    : [c?.code, c?.message].filter(Boolean).join(' ') || e?.message || String(e);
  let host = ''; try { host = new URL(url).host; } catch { }
  return new NetworkError(`Falha de rede ao falar com ${host || 'a loja'} (${why}). Verifique a internet do servidor e tente de novo.`);
}

/** Números inteiros maiores que 2^53 (ids da Shein) viram texto, senão ids diferentes ficariam iguais. */
export function parseBigIntText(text: string) {
  return JSON.parse(text, ((_k: string, v: unknown, ctx?: { source?: string }) => typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(ctx?.source ?? '') ? ctx!.source : v) as any);
}

export async function httpJson(url: string, init: RequestInit & { timeoutMs?: number; retries?: number; bigIntText?: boolean } = {}): Promise<any> {
  const retries = init.retries ?? 3;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30_000) });
      const text = await res.text();
      let body: any = text;
      try { body = text ? (init.bigIntText ? parseBigIntText(text) : JSON.parse(text)) : {}; } catch { /* texto */ }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new HttpError(res.status, `HTTP ${res.status} em ${sanitizeUrl(url)}`, body);
        if (attempt < retries) { await sleep(Math.min(30_000, 1000 * 2 ** attempt + Math.random() * 500)); continue; }
        throw lastErr;
      }
      if (!res.ok) throw new HttpError(res.status, `HTTP ${res.status} em ${sanitizeUrl(url)}: ${short(body)}`, body);
      return body;
    } catch (e: any) {
      if (e instanceof HttpError && e.status < 500 && e.status !== 429) throw e;
      lastErr = e;
      if (attempt < retries) { await sleep(Math.min(30_000, 1000 * 2 ** attempt)); continue; }
    }
  }
  throw networkError(lastErr, url);
}

/** Download (etiquetas). Falha de rede, 429 e 5xx tentam de novo (padrão 2 vezes): baixar a etiqueta não muda nada na loja. */
export async function httpBinary(url: string, init: RequestInit & { timeoutMs?: number; retries?: number } = {}) {
  const retries = init.retries ?? 2;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 60_000) });
      if (!res.ok) {
        const err = new HttpError(res.status, `HTTP ${res.status} em ${sanitizeUrl(url)}: ${(await res.text()).slice(0, 200)}`);
        if ((res.status === 429 || res.status >= 500) && attempt < retries) { lastErr = err; await sleep(1500 * 2 ** attempt); continue; }
        throw err;
      }
      return { contentType: res.headers.get('content-type') ?? 'application/octet-stream', data: Buffer.from(await res.arrayBuffer()) };
    } catch (e) {
      if (e instanceof HttpError) throw e;
      lastErr = e;
      if (attempt < retries) { await sleep(1500 * 2 ** attempt); continue; }
    }
  }
  throw networkError(lastErr, url);
}

/** Remove tokens/assinaturas de URLs antes de logar. */
export function sanitizeUrl(url: string) {
  return url.replace(/(access_token|sign|refresh_token|client_secret|partner_key|app_secret|auth_code|code)=[^&]+/gi, '$1=***');
}
function short(b: unknown) {
  const s = typeof b === 'string' ? b : JSON.stringify(b);
  return s.replace(/"(access_token|refresh_token)"\s*:\s*"[^"]+"/g, '"$1":"***"').slice(0, 300);
}
