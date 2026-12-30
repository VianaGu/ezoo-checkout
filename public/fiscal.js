const FISCAL_UFS = 'AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO'.split(' ');
const FISCAL_CRTS = [[1, 'Simples Nacional'], [2, 'Simples Nacional — excesso de sublimite'], [3, 'Regime normal'], [4, 'MEI']];
const FISCAL_FRETE = [[0, 'Remetente (CIF)'], [1, 'Destinatário (FOB)'], [2, 'Terceiros'], [3, 'Transporte próprio do remetente'], [4, 'Transporte próprio do destinatário'], [9, 'Sem transporte']];
const FISCAL_PAG = [['01', 'Dinheiro'], ['03', 'Cartão de crédito'], ['04', 'Cartão de débito'], ['15', 'Boleto'], ['17', 'PIX']];
const FISCAL_ORIG = [[0, 'Nacional'], [1, 'Importação direta'], [2, 'Importada no mercado interno'], [3, 'Nacional — conteúdo importado acima de 40% até 70%'], [4, 'Nacional — processo produtivo básico'], [5, 'Nacional — conteúdo importado até 40%'], [6, 'Importação direta sem similar nacional'], [7, 'Importada no mercado interno sem similar nacional'], [8, 'Nacional — conteúdo importado acima de 70%']];
const fiscalForm = f => Object.fromEntries(new FormData(f));
const fiscalDate = iso => iso ? new Date(iso).toLocaleDateString('pt-BR', { timeZone: TZ }) : '—';
const fiscalCnpj = c => esc(String(c ?? '').replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5'));
const fiscalOpt = (value, current, label) => `<option value="${esc(value)}" ${String(current ?? '') === String(value) ? 'selected' : ''}>${esc(label)}</option>`;
const fiscalSelect = (name, label, value, choices, blank) => `<label class="f">${label}<select name="${name}">${blank ? fiscalOpt('', value, blank) : ''}${choices.map(([id, text]) => fiscalOpt(id, value, text)).join('')}</select></label>`;
const fiscalInput = (name, label, value, attrs = '') => `<label class="f">${label}<input name="${name}" value="${esc(value ?? '')}" ${attrs}></label>`;
const fiscalBtn = (label, attrs = '', style = '') => `<button class="btn ${style}" ${attrs}>${label}</button>`;
const fiscalFooter = (label = 'Salvar', cancel = false) => `<div class="row" style="justify-content:flex-end;margin-top:14px">${cancel ? fiscalBtn('Cancelar', 'type="button" data-close') : ''}${fiscalBtn(label, '', 'primary')}</div>`;
const fiscalUrl = (aba, id, secao) => `/fiscal?aba=${aba}${id ? '&conta=' + id : ''}${secao ? '&secao=' + secao : ''}`;
const fiscalTab = (url, label, on, count) => `<a class="tab ${on ? 'on' : ''}" ${on ? 'aria-current="page"' : ''} data-link href="${esc(url)}">${label}${count == null ? '' : ` <span class="cnt">${count}</span>`}</a>`;

function fiscalTable(headers, rows, empty) {
  return `<div class="table-wrap"><table><thead><tr>${headers.map(h => `<th scope="col">${h}</th>`).join('')}</tr></thead>
    <tbody>${rows || `<tr><td colspan="${headers.length}" class="muted">${empty}</td></tr>`}</tbody></table></div>`;
}

function fiscalRules(e = {}) {
  return `<div class="grid2">
    ${fiscalInput('nat_op', 'Natureza da operação', e.nat_op, 'maxlength="60"')}
    ${fiscalSelect('csosn', 'CSOSN (Simples Nacional)', e.csosn, [102, 103, 300, 400].map(n => [n, n]), '—')}
    ${fiscalInput('cfop_dentro', 'CFOP dentro do estado', e.cfop_dentro, 'inputmode="numeric" pattern="[1-7][0-9]{3}"')}
    ${fiscalInput('cfop_fora', 'CFOP para outro estado', e.cfop_fora, 'inputmode="numeric" pattern="[1-7][0-9]{3}"')}
    ${fiscalInput('cst_icms', 'CST do ICMS (regime normal)', e.cst_icms, 'maxlength="3"')}
    ${fiscalInput('cst_pis', 'CST do PIS', e.cst_pis, 'inputmode="numeric" pattern="[0-9]{2}"')}
    ${fiscalInput('cst_cofins', 'CST da COFINS', e.cst_cofins, 'inputmode="numeric" pattern="[0-9]{2}"')}
    ${fiscalSelect('mod_frete', 'Modalidade do frete', e.mod_frete, FISCAL_FRETE, '—')}
    ${fiscalSelect('t_pag', 'Forma de pagamento padrão', e.t_pag, [...FISCAL_PAG, ['99', 'Outros (intermediador)']], '—')}
  </div>${fiscalInput('inf_cpl', 'Informações complementares', e.inf_cpl)}
  <h4 style="margin:18px 0 4px">Devolução</h4>
  <p class="muted" style="margin:0 0 8px">Regra da NF-e de devolução (entrada). Preencha com os dados do contador; sem eles a devolução fica bloqueada.</p>
  <div class="grid2">
    ${fiscalInput('dev_nat_op', 'Natureza da operação da devolução', e.dev_nat_op, 'maxlength="60"')}
    ${fiscalSelect('dev_csosn', 'CSOSN da devolução', e.dev_csosn, [102, 103, 300, 400, 900].map(n => [n, n]), '—')}
    ${fiscalInput('dev_cfop_dentro', 'CFOP da devolução dentro do estado', e.dev_cfop_dentro, 'inputmode="numeric" pattern="[1-7][0-9]{3}"')}
    ${fiscalInput('dev_cfop_fora', 'CFOP da devolução para outro estado', e.dev_cfop_fora, 'inputmode="numeric" pattern="[1-7][0-9]{3}"')}
    ${fiscalInput('dev_cst_pis', 'CST do PIS na devolução', e.dev_cst_pis, 'inputmode="numeric" pattern="[0-9]{2}"')}
    ${fiscalInput('dev_cst_cofins', 'CST da COFINS na devolução', e.dev_cst_cofins, 'inputmode="numeric" pattern="[0-9]{2}"')}
  </div>`;
}

function fiscalCompanyForm(e = {}) {
  return `<form data-company>
    <div class="grid2">
      ${fiscalInput('cnpj', 'CNPJ', e.cnpj, e.id ? 'readonly' : 'required inputmode="numeric"')}
      ${fiscalInput('ie', 'Inscrição estadual', e.ie, 'required')}
      ${fiscalInput('razao', 'Razão social', e.razao, 'required')}
      ${fiscalInput('fantasia', 'Nome fantasia', e.fantasia)}
      ${fiscalSelect('crt', 'Regime tributário (CRT)', e.crt || 1, FISCAL_CRTS)}
      ${fiscalSelect('uf', 'UF', e.uf || 'SP', FISCAL_UFS.map(u => [u, u]))}
      ${fiscalInput('lgr', 'Rua', e.lgr, 'required')}
      ${fiscalInput('nro', 'Número', e.nro, 'required')}
      ${fiscalInput('cpl', 'Complemento', e.cpl)}
      ${fiscalInput('bairro', 'Bairro', e.bairro, 'required')}
      ${fiscalInput('xmun', 'Município', e.xmun, 'required')}
      ${fiscalInput('cmun', 'Código IBGE do município', e.cmun, 'required inputmode="numeric" pattern="[0-9]{7}"')}
      ${fiscalInput('cep', 'CEP', e.cep, 'required inputmode="numeric"')}
      ${fiscalInput('fone', 'Telefone', e.fone, 'type="tel"')}
    </div>
    <details style="margin-top:16px"><summary>Regra fiscal própria da empresa</summary>
      <p class="muted">A regra própria preenche os campos que estiverem vazios na classe vinculada.</p>
      ${fiscalRules(e)}
    </details>
    ${fiscalFooter('Salvar empresa')}
  </form>`;
}

function fiscalBindForm(form, action, success) {
  if (!form) return;
  form.onsubmit = async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"],button:not([type])');
    const error = form.querySelector('[data-form-error]');
    if (error) error.textContent = '';
    if (button) button.disabled = true;
    try {
      const result = await action(fiscalForm(form));
      if (success) success(result);
    } catch (e) {
      if (error) error.textContent = e.message;
      // A confirmação (ask) troca a janela; com o formulário fora da tela, o erro precisa de um aviso que não some sozinho.
      if (!form.isConnected) alert('Não foi salvo: ' + e.message); else toast(e.message, 'err');
    } finally {
      form.querySelectorAll('input[type="password"]').forEach(p => { p.value = ''; });
      if (button) button.disabled = false;
    }
  };
}

const fiscalPost = (path, body) => api('/api/fiscal' + path, { method: 'POST', body });
const fiscalSaved = message => { toast(message, 'ok'); render(); };

function fiscalCertForm(id) {
  return `<form data-certificate><div class="grid2">
    <label class="f">Arquivo A1<input name="arquivo" type="file" required><small class="muted">Serve .pfx, .p12 ou o arquivo sem extensão que a certificadora manda.</small></label>
    ${fiscalInput('senha', 'Senha do certificado', '', 'type="password" autocomplete="off" required')}
    ${id ? '' : fiscalSelect('uf', 'UF da empresa', 'SP', FISCAL_UFS.map(u => [u, u]))}
  </div><p class="muted" data-form-error role="alert"></p>${fiscalFooter(id ? 'Salvar certificado' : 'Cadastrar pelo certificado')}</form>`;
}

function fiscalBindCert(root, id, onSaved) {
  const form = root.querySelector('[data-certificate]');
  fiscalBindForm(form, async data => {
    data.pfx = await fileB64(data.arquivo);
    delete data.arquivo;
    return fiscalPost(id ? `/emitters/${id}/certificado` : '/certificado-novo', data);
  }, onSaved);
}

function fiscalCertStatus(e) {
  if (!(e.tem_certificado ?? e.cert_file)) return '<span class="tag err">Pendente</span>';
  if (!e.cert_validade) return '<span class="tag neutral">Enviado</span>';
  const expired = Date.parse(e.cert_validade) <= Date.now();
  return `<span class="tag ${expired ? 'err' : 'ok'}">${expired ? 'Vencido' : 'Válido'}</span> <span class="muted">${fiscalDate(e.cert_validade)}</span>`;
}

function fiscalCompanyList(main, emitters, adm) {
  main.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:10px">
      <h2 style="margin:0">Empresas (${emitters.length})</h2>${adm ? fiscalBtn('Adicionar uma conta', 'id="fiscal-add-company"', 'primary') : ''}
    </div>` + fiscalTable(['Conta da Nota Fiscal', 'CNPJ', 'Loja associada', 'Classe de imposto padrão', 'Certificado A1', 'Estado', 'Ações'],
    emitters.map(e => `<tr>
      <td><b>${esc(e.razao)}</b><br>${AMB(e.ambiente)}</td><td class="mono">${fiscalCnpj(e.cnpj)}<br><span class="muted">${esc(e.uf)} · ${esc(FISCAL_CRTS.find(([v]) => v === e.crt)?.[1])}</span></td>
      <td><a class="btn small" data-link href="${fiscalUrl('empresas', e.id, 'lojas')}">${e.lojas ? `Lojas (${e.lojas})` : adm ? 'Associar loja' : 'Sem lojas'}</a></td>
      <td>${e.classe ? esc(e.classe) : '<span class="muted">Regra própria</span>'}</td>
      <td>${fiscalCertStatus(e)}</td><td><span class="tag ${e.active ? 'ok' : 'neutral'}">${e.active ? 'Ativa' : 'Inativa'}</span></td>
      <td><a class="btn small" data-link href="${fiscalUrl('empresas', e.id)}">Configurações</a></td></tr>`).join(''), 'Nenhuma conta de NF-e cadastrada.');
  const add = main.querySelector('#fiscal-add-company');
  if (add) add.onclick = () => modal(`<h3>Adicionar uma conta NF-e</h3><h4>Certificado A1</h4>
    <p class="muted">O sistema lê o CNPJ e consulta os dados disponíveis na SEFAZ.</p>${fiscalCertForm()}
    <details><summary>Preencher cadastro manualmente</summary>${fiscalCompanyForm()}</details>
    <div class="row" style="margin-top:14px"><button class="btn" data-close>Fechar</button></div>`, {
    onOpen(root, close) {
      fiscalBindCert(root, null, r => {
        close();
        toast(r.faltando.length ? `Conta cadastrada. Complete: ${r.faltando.join(', ')}.` : 'Conta e certificado salvos.', r.faltando.length ? 'warn' : 'ok');
        go(fiscalUrl('empresas', r.id, 'empresa'));
      });
      fiscalBindForm(root.querySelector('[data-company]'), b => fiscalPost('/emitters', b), r => {
        close();
        toast('Empresa salva.', 'ok');
        go(fiscalUrl('empresas', r.id, 'empresa'));
      });
    },
  });
}

function fiscalClasses(main, classes, adm) {
  main.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:10px"><h2 style="margin:0">Classe de Impostos</h2>
    ${adm ? fiscalBtn('Adicionar classe', 'id="fiscal-add-class"', 'primary') : ''}</div>`
    + fiscalTable(['Classe', 'Regime de referência', 'Natureza da operação', 'CFOP interno / interestadual', 'Empresas', 'Ações'],
      classes.map(c => `<tr><td><b>${esc(c.name)}</b></td><td>${esc(FISCAL_CRTS.find(([v]) => v === c.crt_alvo)?.[1] ?? '—')}</td>
        <td>${esc(c.nat_op ?? '—')}</td><td>${c.cfop_dentro ?? '—'} / ${c.cfop_fora ?? '—'}</td><td>${c.contas}</td>
        <td>${fiscalBtn(adm ? 'Editar' : 'Ver', `data-edit-class="${c.id}"`, 'small')}
        ${adm && !c.contas ? fiscalBtn('Excluir', `data-delete-class="${c.id}"`, 'small danger') : ''}</td></tr>`).join(''), 'Nenhuma classe de impostos cadastrada.');
  const show = (c = {}) => modal(`<h3>${c.id ? 'Classe de impostos' : 'Adicionar classe de impostos'}</h3><form>
    <fieldset style="border:0;padding:0;margin:0" ${adm ? '' : 'disabled'}>
      <div class="grid2">${fiscalInput('name', 'Nome da classe', c.name, 'required maxlength="100"')}
        ${fiscalSelect('crt_alvo', 'Regime de referência', c.crt_alvo, FISCAL_CRTS, 'Qualquer regime')}</div>
      ${fiscalRules(c)}
    </fieldset><div class="row" style="justify-content:flex-end;margin-top:14px">
      <button type="button" class="btn" data-close>Fechar</button>${adm ? fiscalBtn('Salvar classe', '', 'primary') : ''}
    </div></form>`, { onOpen(root, close) {
    if (adm) fiscalBindForm(root.querySelector('form'), b => fiscalPost('/classes', { ...b, id: c.id }), () => { close(); fiscalSaved('Classe salva.'); });
  } });
  const add = main.querySelector('#fiscal-add-class');
  if (add) add.onclick = () => show();
  main.querySelectorAll('[data-edit-class]').forEach(b => { b.onclick = () => show(classes.find(c => c.id === Number(b.dataset.editClass))); });
  main.querySelectorAll('[data-delete-class]').forEach(b => { b.onclick = async () => {
    if (!confirm('Excluir esta classe de impostos?')) return;
    try { await api('/api/fiscal/classes/' + b.dataset.deleteClass, { method: 'DELETE' }); fiscalSaved('Classe excluída.'); }
    catch (e) { toast(e.message, 'err'); }
  }; });
}

async function fiscalShops(main, e, lojas, shops, adm) {
  const autoJobs = adm ? await api('/api/fiscal/automatico') : [];
  const free = shops.filter(s => !s.emitter_id);
  const permitePercentual = s => ['shopee', 'mercado', 'tiktok'].includes(s?.platform);
  const permiteAutomatica = s => ['shopee', 'mercado', 'tiktok'].includes(s?.platform);
  main.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:10px"><h2 style="margin:0">Lojas associadas</h2>
    ${adm ? fiscalBtn('Adicionar loja', `id="fiscal-add-shop" ${free.length ? '' : 'disabled'}`, 'primary') : ''}</div>
    <p class="muted">Configure a fração do valor da venda que será informada na NF-e. Confirme a regra fiscal aplicável com seu contador antes de usar.</p>`
    + fiscalTable(['Plataforma', 'Loja', 'Valor da NF-e', 'Frete do comprador', 'Emissão pelo Checkout', 'Emissão automática', 'Ações'],
      lojas.map(s => `<tr><td>${esc(PLATFORM[s.platform] ?? s.platform)}</td><td>${esc(s.name)}</td>
        <td>${s.valor_percentual_bps == null ? '100%' : `${(s.valor_percentual_bps / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`}</td>
        <td>${s.inclui_frete ? 'Incluído' : 'Excluído'}</td><td>${s.emissao_ativa ? 'Ativa' : 'Desligada'}</td>
        <td>${s.emissao_automatica ? '<span class="tag warn">Ligada</span>' : 'Desligada'}${s.organizar_automatico ? '<br><span class="tag warn">Organiza o envio</span>' : ''}${s.auto_processando ? `<br><span class="muted">${s.auto_processando} em andamento</span>` : ''}${s.auto_bloqueadas ? `<br><span class="err-text">${s.auto_bloqueadas} precisam de revisão</span>` : ''}</td>
        <td>${adm ? fiscalBtn('Editar', `data-edit-shop="${s.shop_id}"`, 'small') + ' ' + fiscalBtn('Remover', `data-remove-shop="${s.shop_id}"`, 'small danger') : esc(s.intermed_id ?? '—')}</td></tr>`).join(''), 'Nenhuma loja associada a esta empresa.');
  if (!free.length && adm) main.insertAdjacentHTML('beforeend', '<p class="muted">Para transferir uma loja, remova a associação na conta anterior.</p>');
  if (adm && autoJobs.length) {
    main.insertAdjacentHTML('beforeend', `<h3>Emissões automáticas em andamento ou para revisar</h3>${fiscalTable(['Pedido', 'Loja', 'Situação', 'Tentativas', 'Detalhe', 'Ação'], autoJobs.map(j => `<tr><td class="mono">${esc(j.order_number)}</td><td>${esc(j.shop_name)}</td><td>${j.status === 'bloqueada' ? '<span class="tag err">Revisar</span>' : '<span class="tag warn">Processando</span>'}</td><td>${j.attempts}</td><td>${esc(j.last_error ?? 'Aguardando retorno')}</td><td>${j.status === 'bloqueada' ? fiscalBtn('Tentar novamente', `data-retry-auto="${j.order_id}"`, 'small') : '—'}</td></tr>`).join(''), 'Nenhuma.')}`);
    main.querySelectorAll('[data-retry-auto]').forEach(button => button.onclick = async () => {
      if (!confirm('Tentar emitir novamente esta nota? A operação poderá enviar uma NF-e real à SEFAZ.')) return;
      try { await api(`/api/fiscal/automatico/${button.dataset.retryAuto}/tentar`, { method: 'POST' }); fiscalSaved('Nova tentativa automática iniciada.'); }
      catch (error) { toast(error.message, 'err'); }
    });
  }
  const show = shop => modal(`<h3>${shop ? 'Editar loja associada' : 'Adicionar loja'}</h3><form>
    ${shop ? `<p><b>${esc(shop.name)}</b></p>` : fiscalSelect('shop', 'Loja', free[0]?.shop_id, free.map(s => [s.shop_id, `${PLATFORM[s.platform] ?? s.platform} · ${s.name}`]))}
    <div class="grid2">
      ${fiscalInput('intermed_cnpj', 'CNPJ do intermediador', shop?.intermed_cnpj, 'inputmode="numeric"')}
      ${fiscalInput('intermed_id', 'Identificação da loja no marketplace', shop?.intermed_id)}
    </div>
    <p class="row"><button type="button" class="btn small" data-intermed-api>Buscar pela API</button><span class="muted" data-intermed-status></span></p>
    <p><label><input type="checkbox" name="inclui_frete" ${shop?.inclui_frete === 0 ? '' : 'checked'}> Incluir o frete do comprador</label></p>
    ${fiscalInput('valor_percentual', 'Percentual do valor da venda na NF-e (%)', shop?.valor_percentual_bps == null ? '100' : (shop.valor_percentual_bps / 100).toFixed(2), 'type="number" min="0.01" max="100" step="0.01" required')}
    <p class="muted" data-pct-fixo hidden>Nesta plataforma a NF-e sai sempre com o valor cheio da venda (100%), por isso o campo fica travado.</p>
    <p class="muted" data-pct-exemplo>Exemplo: 10% de um pedido de R$ 10,00 resulta em NF-e de R$ 1,00. O percentual vale para todos os pedidos desta loja, inclusive emissões automáticas.</p>
    <p><label><input type="checkbox" name="emissao_ativa" ${shop?.emissao_ativa ? 'checked' : ''}> Emitir NF-e pelo Checkout</label></p>
    <p><label><input type="checkbox" name="emissao_automatica" ${shop?.emissao_automatica ? 'checked' : ''}> Emitir automaticamente os próximos pedidos elegíveis</label></p>
    <p><label><input type="checkbox" name="organizar_automatico" ${shop?.organizar_automatico ? 'checked' : ''}> Organizar o envio automaticamente (marcar a coleta depois que a nota for aceita — só Shopee e TikTok)</label></p>
    <p class="notice">Quando ativada, transmite NF-e de produção à SEFAZ e tenta enviar a nota autorizada ao marketplace. Só considera pedidos recebidos depois da ativação; pedidos com nota existente, cancelados ou de fulfillment ficam de fora. O percentual configurado será aplicado automaticamente.</p>
    ${fiscalFooter('Salvar associação', true)}</form>`, { onOpen(root, close) {
    const form = root.querySelector('form');
    const pick = form.elements.shop;
    const selectedShop = () => shop ?? free.find(s => s.shop_id === Number(pick?.value));
    const updateControls = () => {
      form.elements.emissao_automatica.disabled = !permiteAutomatica(selectedShop());
      form.elements.organizar_automatico.disabled = !['shopee', 'tiktok'].includes(selectedShop()?.platform);
      const fixo = !permitePercentual(selectedShop());
      form.elements.valor_percentual.disabled = fixo;
      root.querySelector('[data-pct-fixo]').hidden = !fixo;
      root.querySelector('[data-pct-exemplo]').hidden = fixo;
    };
    const reset = () => {
      const selected = selectedShop();
      form.elements.intermed_cnpj.value = selected?.intermed_cnpj ?? '';
      form.elements.intermed_id.value = selected?.intermed_id ?? '';
      form.elements.inclui_frete.checked = selected?.inclui_frete !== 0;
      form.elements.valor_percentual.value = !permitePercentual(selected) ? '100' : selected?.valor_percentual_bps == null ? '100' : (selected.valor_percentual_bps / 100).toFixed(2);
      updateControls();
      if (!form.elements.intermed_cnpj.value || !form.elements.intermed_id.value) buscarIntermediador();
    };
    const status = form.querySelector('[data-intermed-status]');
    async function buscarIntermediador(forcar = false) {
      const selected = selectedShop(); if (!selected) return;
      status.textContent = ' Consultando…';
      try {
        const r = await api('/api/fiscal/shops/' + selected.shop_id + '/intermediador');
        if (selectedShop() !== selected) return;
        if (r.cnpj && (forcar || !form.elements.intermed_cnpj.value)) form.elements.intermed_cnpj.value = r.cnpj;
        if (r.id && (forcar || !form.elements.intermed_id.value)) form.elements.intermed_id.value = r.id;
        status.textContent = r.erro ? ' CNPJ preenchido. Identificação não veio da API: ' + r.erro : r.cnpj && r.id ? ' Preenchido pela API. Confira e salve.' : ` ${r.cnpj ? 'Identificação da loja' : 'CNPJ do intermediador'} não disponível pela API: preencha à mão.`;
      } catch (error) { status.textContent = ' ' + error.message; }
    }
    form.querySelector('[data-intermed-api]').onclick = () => buscarIntermediador(true);
    if (pick) pick.onchange = reset;
    reset();
    fiscalBindForm(form, async b => {
      if (b.emissao_ativa && !shop?.emissao_ativa && !confirm('O emissor anterior desta loja já foi desligado?')) return;
      let confirmAuto;
      const anteriorBps = shop?.valor_percentual_bps ?? 10000;
      const novoBps = b.valor_percentual ? Math.round(Number(b.valor_percentual) * 100) : 10000;
      if (shop?.emissao_automatica && b.emissao_automatica && novoBps !== anteriorBps &&
          !confirm(`A emissão automática está ligada. O novo percentual (${(novoBps / 100).toLocaleString('pt-BR')}%) será aplicado a todos os próximos pedidos elegíveis desta loja. Continuar?`)) return;
      if (b.emissao_automatica && !shop?.emissao_automatica) {
        const percentual = Number(b.valor_percentual);
        const modoValor = ` O percentual configurado (${percentual}%) será aplicado a todos os próximos pedidos elegíveis desta loja.`;
        const approval = await ask(`A partir dos próximos pedidos elegíveis, o Checkout enviará NF-e de produção à SEFAZ e tentará encaminhar a nota autorizada ao marketplace.${modoValor}`, { label: 'Digite ATIVAR EMISSÃO AUTOMÁTICA', okText: 'Ativar' });
        if (!approval) return;
        confirmAuto = approval.text;
      }
      let organizarPendentes = false;
      if (b.organizar_automatico && !shop?.organizar_automatico) {
        if (!confirm('O Checkout vai marcar a coleta sozinho nesta loja, assim que o marketplace aceitar a nota. Isso não dá para desfazer pelo Checkout. Ligar?')) return;
        organizarPendentes = confirm('Organizar também os pedidos que já têm nota e ainda estão esperando?\n\nOK = organizar esses também. Cancelar = só os próximos.');
      }
      return fiscalPost('/shops/' + (shop?.shop_id ?? b.shop), {
        organizar_automatico: !!b.organizar_automatico, confirmOrganizar: !!b.organizar_automatico, organizarPendentes,
        emitter_id: e.id, emitter_anterior: shop ? e.id : null, intermed_cnpj: b.intermed_cnpj, intermed_id: b.intermed_id,
        inclui_frete: !!b.inclui_frete, emissao_ativa: !!b.emissao_ativa,
        valor_percentual_bps: b.valor_percentual ? Math.round(Number(b.valor_percentual) * 100) : null,
        emissao_automatica: !!b.emissao_automatica, confirmAuto,
      });
    }, result => { if (result) { close(); fiscalSaved('Loja associada.'); } });
  } });
  const add = main.querySelector('#fiscal-add-shop');
  if (add) add.onclick = () => show();
  main.querySelectorAll('[data-edit-shop]').forEach(b => { b.onclick = () => show(lojas.find(s => s.shop_id === Number(b.dataset.editShop))); });
  main.querySelectorAll('[data-remove-shop]').forEach(b => { b.onclick = async () => {
    if (!confirm('Remover a associação e desligar a emissão desta loja?')) return;
    const s = lojas.find(row => row.shop_id === Number(b.dataset.removeShop));
    try { await fiscalPost('/shops/' + s.shop_id, { ...s, emitter_id: null, emitter_anterior: e.id, emissao_ativa: false }); fiscalSaved('Associação removida.'); }
    catch (err) { toast(err.message, 'err'); }
  }; });
}

async function fiscalCompany(main, id, section, shops, adm) {
  const { conta: e, efetiva, lojas, classes } = await api('/api/fiscal/emitters/' + id);
  const path = '/emitters/' + id;
  const sections = { conta: 'Conta da Nota Fiscal', empresa: 'Informação da Empresa', serie: 'Número da Série', certificado: 'Certificado A1', lojas: 'Loja Associada', impostos: 'Classe de Impostos' };
  section = Object.hasOwn(sections, section) ? section : 'conta';
  main.innerHTML = `<a class="btn small" data-link href="${fiscalUrl('empresas')}">← Todas as empresas</a>
    <h2>${esc(e.razao)} <span class="muted mono">${fiscalCnpj(e.cnpj)}</span></h2>
    <nav class="tabs" aria-label="Configurações da conta NF-e">${Object.entries(sections).map(([k, title]) => fiscalTab(fiscalUrl('empresas', id, k), title, section === k)).join('')}</nav>
    <div data-account-panel></div>`;
  const panel = main.querySelector('[data-account-panel]');
  if (section === 'lojas') return fiscalShops(panel, e, lojas, shops, adm);
  panel.className = 'card';
  if (section === 'empresa') {
    panel.innerHTML = `<fieldset style="border:0;padding:0;margin:0" ${adm ? '' : 'disabled'}>${fiscalCompanyForm(e)}</fieldset>
      ${adm && e.tem_certificado ? fiscalBtn('Preencher pela SEFAZ', 'data-sefaz') : ''}`;
    if (adm) fiscalBindForm(panel.querySelector('form'), b => fiscalPost('/emitters', b), () => fiscalSaved('Empresa salva.'));
    const refresh = panel.querySelector('[data-sefaz]');
    if (refresh) refresh.onclick = async () => {
      refresh.disabled = true;
      try { await fiscalPost(path + '/sefaz'); fiscalSaved('Cadastro atualizado pela SEFAZ.'); }
      catch (err) { toast(err.message, 'err'); refresh.disabled = false; }
    };
  }
  if (section === 'serie') {
    panel.innerHTML = `<p>Série atual <b>${e.serie}</b> · Próxima NF-e em homologação <b>${e.next_number_homolog}</b> · Próxima NF-e em produção <b>${e.next_number_prod}</b></p>
      ${adm ? `<form data-series><div class="grid2">${fiscalInput('serie', 'Série da NF-e', e.serie, 'type="number" min="1" max="889" required')}</div>${fiscalFooter('Salvar série')}</form>
        <form data-next><h3>Numeração da próxima nota</h3><div class="grid2">
        ${fiscalSelect('ambiente', 'Ambiente', e.ambiente, [[2, 'Homologação'], [1, 'Produção']])}
        ${fiscalInput('next', 'Próximo número', e.ambiente === 1 ? e.next_number_prod : e.next_number_homolog, 'type="number" min="1" max="999999999" required')}
        </div>${fiscalFooter('Salvar numeração')}</form>` : ''}`;
    const next = panel.querySelector('[data-next]');
    if (next) next.elements.ambiente.onchange = () => { next.elements.next.value = next.elements.ambiente.value === '1' ? e.next_number_prod : e.next_number_homolog; };
    fiscalBindForm(panel.querySelector('[data-series]'), b => fiscalPost(path + '/serie', b), () => fiscalSaved('Série salva.'));
    fiscalBindForm(next, b => fiscalPost(path + '/numero', b), () => fiscalSaved('Numeração salva.'));
  }
  if (section === 'certificado') {
    panel.innerHTML = `<p>Certificado A1 ${fiscalCertStatus(e)}</p>${adm ? fiscalCertForm(id) : ''}`;
    if (adm) fiscalBindCert(panel, id, () => fiscalSaved('Certificado salvo.'));
  }
  if (section === 'impostos') {
    panel.innerHTML = `<form><fieldset style="border:0;padding:0;margin:0" ${adm ? '' : 'disabled'}>
      ${fiscalSelect('classId', 'Classe de imposto padrão', e.tax_class_id, classes.map(c => [c.id, c.name]), 'Usar regra própria da empresa')}
      ${adm ? fiscalFooter('Salvar classe padrão') : ''}</fieldset></form>
      <p class="muted">Os campos preenchidos na classe têm prioridade. Os demais vêm da regra própria da empresa.</p>
      <details><summary>Ver regra em uso</summary><fieldset disabled style="border:0;padding:0;margin:10px 0 0">${fiscalRules(efetiva)}</fieldset></details>`;
    if (adm) fiscalBindForm(panel.querySelector('form'), b => fiscalPost(path + '/classe', b), () => fiscalSaved('Classe padrão salva.'));
  }
  if (section === 'conta') {
    panel.innerHTML = `<p>Estado <span class="tag ${e.active ? 'ok' : 'neutral'}">${e.active ? 'Ativa' : 'Inativa'}</span> · Ambiente ${AMB(e.ambiente)}</p>
      <p class="muted">${lojas.length} loja(s) associada(s) · ${e.lojas_ativas ?? 0} com emissão habilitada</p><div class="row">
      ${e.tem_certificado ? fiscalBtn('Testar SEFAZ', 'data-test') : ''}
      ${adm ? fiscalBtn(e.ambiente === 1 ? 'Voltar para homologação' : 'Ligar produção…', 'data-env', e.ambiente === 1 ? '' : 'danger') : ''}
      ${adm ? fiscalBtn(e.active ? 'Desativar conta' : 'Ativar conta', 'data-active', e.active ? 'danger' : '') : ''}</div>`;
    const test = panel.querySelector('[data-test]');
    if (test) test.onclick = async () => {
      test.disabled = true;
      try { const r = await fiscalPost(path + '/status'); toast(`SEFAZ-${r.uf} · ${r.cStat} ${r.xMotivo}`, r.cStat === '107' ? 'ok' : 'warn'); }
      catch (err) { toast(err.message, 'err'); } finally { test.disabled = false; }
    };
    const env = panel.querySelector('[data-env]');
    if (env) env.onclick = async () => {
      const r = e.ambiente === 2 ? await ask('Ligar emissão em produção', { label: 'Digite o CNPJ do emitente', okText: 'Ligar produção' }) : {};
      if (!r) return;
      try { await fiscalPost(path + '/ambiente', { ambiente: e.ambiente === 2 ? 1 : 2, cnpj: r.text }); fiscalSaved('Ambiente atualizado.'); }
      catch (err) { toast(err.message, 'err'); }
    };
    const active = panel.querySelector('[data-active]');
    if (active) active.onclick = async () => {
      if (!confirm(e.active ? 'Desativar a conta e suspender novas emissões por este CNPJ?' : 'Reativar a conta e restaurar a emissão das lojas habilitadas?')) return;
      try { await fiscalPost(path + '/ativo', { active: !e.active }); fiscalSaved(e.active ? 'Conta desativada.' : 'Conta reativada.'); }
      catch (err) { toast(err.message, 'err'); }
    };
  }
}

function fiscalSettings(main, pendentes) {
  main.innerHTML = `<h2>Dados fiscais dos produtos</h2>
    <form class="row card" data-fiscal-search>${fiscalInput('q', 'Buscar no catálogo por SKU ou nome', '', 'required maxlength="100"')}
      ${fiscalBtn('Buscar', 'type="submit"')}</form><div data-fiscal-results></div>
    <h3>Pendências nos pedidos de marketplace</h3><p class="muted">Produtos, inclusive os de dentro dos kits, com NCM ou origem pendente em pedidos prontos para envio.</p>`
    + fiscalTable(['SKU', 'Produto', 'Pedidos', 'Dados fiscais'],
      pendentes.map(x => `<tr><td class="mono">${x.kind === 'kit' ? 'KIT ' : ''}${esc(x.sku)}</td><td>${esc(x.name)}</td><td>${x.pedidos}</td>
        <td><form class="row" data-item="${x.kind}/${x.id}">
          ${fiscalInput('ncm', 'NCM', x.ncm, 'required inputmode="numeric" pattern="[0-9]{8}" size="9"')}
          ${fiscalSelect('origem', 'Origem', x.origem, FISCAL_ORIG, 'Selecione')}
          ${fiscalInput('cest', 'CEST', x.cest, 'inputmode="numeric" pattern="[0-9]{7}" size="8"')}
          ${fiscalBtn('Salvar', 'type="submit"', 'small')}</form></td></tr>`).join(''), 'Sem pendências nos pedidos prontos.');
  const search = main.querySelector('[data-fiscal-search]');
  fiscalBindForm(search, b => api('/api/fiscal/catalogo?q=' + encodeURIComponent(b.q)), rows => {
    const results = main.querySelector('[data-fiscal-results]');
    results.innerHTML = fiscalTable(['SKU', 'Tipo', 'Produto', 'NCM', 'Ações'],
      rows.map((r, index) => `<tr><td>${esc(r.sku)}</td><td>${r.kind === 'kit' ? 'Kit' : 'Produto'}</td><td>${esc(r.name)}</td>
        <td>${esc(r.ncm ?? '—')}</td><td>${fiscalBtn('Editar dados fiscais', `data-edit-catalog="${index}"`, 'small')}</td></tr>`).join(''), 'Nenhum item encontrado.');
    results.querySelectorAll('[data-edit-catalog]').forEach(b => { b.onclick = () => {
      const r = rows[Number(b.dataset.editCatalog)];
      return modal(`<h3>Dados fiscais · ${esc(r.sku)}</h3><form><div class="grid2">
        ${fiscalInput('ncm', 'NCM', r.ncm, 'required inputmode="numeric" pattern="[0-9]{8}"')}
        ${fiscalSelect('origem', 'Origem', r.origem, FISCAL_ORIG, 'Selecione')}
        ${fiscalInput('cest', 'CEST', r.cest, 'inputmode="numeric" pattern="[0-9]{7}"')}
        </div>${fiscalFooter('Salvar', true)}</form>`, { onOpen(root, close) {
        const form = root.querySelector('form');
        form.elements.origem.required = true;
        fiscalBindForm(form, data => fiscalPost('/' + r.kind + '/' + r.id, data), () => {
          close();
          toast('Dados fiscais salvos.', 'ok');
          search.requestSubmit();
        });
      } });
    }; });
  });
  main.querySelectorAll('[data-item]').forEach(form => fiscalBindForm(form, b => {
    if (b.origem === '') throw new Error('Selecione a origem da mercadoria.');
    return fiscalPost('/' + form.dataset.item, b);
  }, () => fiscalSaved('Dados fiscais salvos.')));
}

async function pageFiscal(main) {
  const q = new URLSearchParams(location.search);
  const tabs = { empresas: 'Empresas', classes: 'Classe de Impostos', configuracao: 'Configuração', manuais: 'Pedidos manuais', emitindo: 'Emitindo agora', enviando: 'Enviando ao marketplace', notas: 'Notas emitidas', devolucoes: 'Devoluções' };
  const aba = Object.hasOwn(tabs, q.get('aba')) ? q.get('aba') : 'empresas';
  const id = Number(q.get('conta'));
  const adm = can('administrador');
  const [{ emitters, shops, pendentes }, classes, orders, physicalStores] = await Promise.all([
    api('/api/fiscal'), api('/api/fiscal/classes'),
    aba === 'manuais' ? api('/api/fiscal/manuais') : [],
    aba === 'manuais' ? api('/api/fiscal/lojas-fisicas').catch(err => {
      if (err.status === 404 && err.data?.error === 'ROTA') return null;
      throw err;
    }) : [],
  ]);
  main.innerHTML = `<h1>Notas fiscais</h1><nav class="tabs" aria-label="Notas fiscais">${Object.entries(tabs).map(([k, label]) =>
    fiscalTab(fiscalUrl(k), label, k === aba, { empresas: emitters.length, classes: classes.length }[k])).join('')}</nav><div data-fiscal-panel></div>`;
  const panel = main.querySelector('[data-fiscal-panel]');
  if (aba === 'empresas' && Number.isInteger(id) && id > 0) return fiscalCompany(panel, id, q.get('secao'), shops, adm);
  if (aba === 'empresas') return fiscalCompanyList(panel, emitters, adm);
  if (aba === 'classes') return fiscalClasses(panel, classes, adm);
  if (aba === 'manuais') return fiscalManualOrders(panel, orders, physicalStores, emitters, adm);
  if (aba === 'emitindo' || aba === 'enviando') return fiscalAoVivo(panel, aba);
  if (aba === 'notas') return fiscalIssuedNotes(panel, q);
  if (aba === 'devolucoes') return fiscalReturns(panel, q);
  return fiscalSettings(panel, pendentes);
}

function fiscalCreatePhysicalStore(emitters) {
  return modal(`<h3>Criar loja física</h3><form>
    <div class="grid2">
      ${fiscalInput('name', 'Nome da loja', '', 'required maxlength="100" placeholder="Ex.: Balcão Campinas"')}
      ${fiscalSelect('emitterId', 'Empresa emitente', emitters.length === 1 ? emitters[0].id : '', emitters.map(e => [e.id, e.razao]), 'Selecione')}
    </div>
    <p class="muted">A empresa selecionada emite as notas dos pedidos cadastrados nesta loja.</p>
    <p class="muted" role="alert" data-form-error></p>${fiscalFooter('Criar loja', true)}</form>`, {
    onOpen(root, close) {
      const form = root.querySelector('form');
      form.elements.emitterId.required = true;
      fiscalBindForm(form, b => fiscalPost('/lojas-fisicas', b), loja => { close(); fiscalSaved(`Loja ${loja.name} criada.`); });
    },
  });
}


function fiscalManualEditor(stores, orderId, order = {}) {
  const buyer = order.buyer ?? {};
  const active = stores.filter(s => s.active);
  const choices = active.map(s => [s.id, `${s.name} · ${s.razao}`]);
  const legacy = !!orderId && order.shopId == null;
  if (legacy) choices.unshift(['anterior', 'Venda direta anterior (sem loja)']);
  const current = stores.find(s => s.id === order.shopId);
  if (current && !current.active) choices.unshift([current.id, `${current.name} · Emitente inativo`]);
  const requestId = uuid();
  return modal(`<h3>${orderId ? 'Editar pedido manual' : 'Criar pedido manual'}</h3><form>
    <div class="grid2">
      ${fiscalSelect('shopId', 'Loja física', legacy ? 'anterior' : order.shopId ?? (active.length === 1 ? active[0].id : ''), choices, 'Selecione uma loja')}
      ${fiscalSelect('presence', 'Canal da venda direta', order.presence ?? 1, [[1, 'Presencial'], [2, 'Internet'], [3, 'Telefone']])}
    </div>
    <h4>Comprador</h4><div class="grid2">
      ${fiscalInput('name', 'Nome ou razão social', buyer.name, 'required maxlength="60"')}
      ${fiscalInput('doc', 'CPF ou CNPJ', buyer.doc, 'required inputmode="numeric"')}
      ${fiscalInput('street', 'Rua', buyer.street, 'required maxlength="60"')}
      ${fiscalInput('number', 'Número', buyer.number, 'required maxlength="60"')}
      ${fiscalInput('complement', 'Complemento', buyer.complement, 'maxlength="60"')}
      ${fiscalInput('district', 'Bairro', buyer.district, 'required maxlength="60"')}
      ${fiscalInput('city', 'Município', buyer.city, 'required maxlength="60"')}
      ${fiscalSelect('uf', 'UF', buyer.uf, FISCAL_UFS.map(u => [u, u]), 'Selecione')}
      ${fiscalInput('cep', 'CEP', buyer.cep, 'required inputmode="numeric"')}
      ${fiscalInput('ie', 'Inscrição estadual, se houver', buyer.ie, 'inputmode="numeric"')}
    </div>
    <h4>Itens</h4><div data-manual-items></div>
    ${fiscalBtn('Adicionar item', 'type="button" data-add-line', 'small')}
    <h4>Pagamento</h4><div class="grid2">
      ${fiscalSelect('payment', 'Forma de pagamento', order.payment, FISCAL_PAG, 'Selecione')}
      ${fiscalInput('freight', 'Frete do comprador (R$)', order.freight ?? 0, 'type="number" min="0" step="0.01" required')}
      ${fiscalInput('discount', 'Desconto (R$)', order.discount ?? 0, 'type="number" min="0" step="0.01" required')}
      <p><b>Total <output data-total>R$ 0,00</output></b></p>
    </div><p class="muted" role="alert" data-form-error></p>${fiscalFooter('Salvar pedido', true)}</form>`, {
    onOpen(root, close) {
      const form = root.querySelector('form');
      ['shopId', 'presence', 'uf', 'payment'].forEach(key => { form.elements[key].required = true; });
      const items = form.querySelector('[data-manual-items]');
      const lines = () => Array.from(items.children);
      const total = () => {
        const sum = lines().reduce((acc, line) => acc + Number(line.querySelector('[name="qty"]').value) * Number(line.querySelector('[name="unitPrice"]').value), 0);
        form.querySelector('[data-total]').value = brl(sum + Number(form.elements.freight.value) - Number(form.elements.discount.value));
      };
      let index = 0;
      const add = (item = {}) => {
        if (lines().length >= 100) return;
        const listId = 'fiscal-catalog-' + ++index;
        items.insertAdjacentHTML('beforeend', `<div class="card" style="margin-bottom:8px"><div class="grid2">
          ${fiscalSelect('kind', 'Tipo', item.kind ?? 'produto', [['produto', 'Produto'], ['kit', 'Kit']])}
          ${fiscalInput('sku', 'SKU do catálogo', item.commercialSku, `required maxlength="100" list="${listId}" autocomplete="off"`)}
          ${fiscalInput('qty', 'Quantidade', item.qty ?? 1, 'type="number" min="1" max="99999" step="1" required')}
          ${fiscalInput('unitPrice', 'Preço unitário (R$)', item.unitPrice, 'type="number" min="0.01" step="0.01" required')}
          <datalist id="${listId}"></datalist></div>
          ${fiscalBtn('Remover item', 'type="button" data-remove-line', 'small')}</div>`);
        const line = items.lastElementChild;
        const sku = line.querySelector('[name="sku"]');
        const kind = line.querySelector('[name="kind"]');
        const list = line.querySelector('datalist');
        let timer;
        const search = () => {
          clearTimeout(timer);
          const query = sku.value.trim();
          const type = kind.value;
          list.replaceChildren();
          if (!query) return;
          timer = setTimeout(async () => {
            try {
              const results = await api('/api/fiscal/catalogo?q=' + encodeURIComponent(query));
              if (sku.value.trim() !== query || kind.value !== type) return;
              list.innerHTML = results.filter(r => r.kind === type).map(r => fiscalOpt(r.sku, '', r.name)).join('');
            } catch { /* O SKU digitado ainda pode ser enviado para validação. */ }
          }, 230);
        };
        sku.oninput = search;
        kind.onchange = search;
        line.querySelector('[data-remove-line]').onclick = () => {
          if (lines().length === 1) return toast('O pedido precisa ter pelo menos um item.', 'warn');
          clearTimeout(timer);
          line.remove();
          total();
        };
        return sku;
      };
      (order.items ?? [{}]).forEach(add);
      form.querySelector('[data-add-line]').onclick = () => add()?.focus();
      form.oninput = total;
      total();
      fiscalBindForm(form, b => {
        const buyerKeys = ['name', 'doc', 'street', 'number', 'complement', 'district', 'city', 'uf', 'cep', 'ie'];
        const body = {
          requestId, revision: order.revision, shopId: b.shopId, presence: b.presence, payment: b.payment,
          freight: b.freight, discount: b.discount,
          buyer: Object.fromEntries(buyerKeys.map(key => [key, b[key]])),
          items: lines().map(line => Object.fromEntries(['kind', 'sku', 'qty', 'unitPrice'].map(key => [key, line.querySelector(`[name="${key}"]`).value]))),
        };
        return orderId ? api('/api/fiscal/manuais/' + orderId, { method: 'PUT', body }) : fiscalPost('/manuais', body);
      }, () => { close(); fiscalSaved('Pedido salvo. Você pode emitir a NF-e pela lista.'); });
    },
  });
}

function fiscalManualOrders(main, orders, stores, emitters, adm) {
  const activeEmitters = emitters.filter(e => e.active);
  const serverSupportsStores = stores !== null;
  const ready = serverSupportsStores && stores.some(s => s.active);
  const emptyMessage = adm ? 'Crie uma loja física e vincule a empresa emitente para começar.' : 'Peça a um administrador para cadastrar uma loja física.';
  const guidance = !serverSupportsStores || ready ? '' : !activeEmitters.length ? 'Cadastre ou ative uma empresa em Empresas para poder criar uma loja.' : emptyMessage;
  const serverNotice = serverSupportsStores ? '' : `<div class="notice" role="status">
    <b>Reinicie o servidor para usar lojas físicas.</b>
    Feche a janela do servidor, abra o Checkout novamente e recarregue esta página.
  </div>`;
  const notes = o => o.notas.filter(n => ['autorizada', 'processando'].includes(n.status));
  const issue = o => {
    const current = o.notas.find(n => n.ambiente === o.ambiente);
    return !current || ['rejeitada', 'erro'].includes(current.status);
  };
  main.innerHTML = `<div class="row" style="justify-content:space-between;margin-bottom:10px">
      <h2 style="margin:0">Pedidos manuais</h2><div class="row">
        ${adm ? fiscalBtn('Criar loja física', `data-new-physical-store ${serverSupportsStores && activeEmitters.length ? '' : 'disabled'}`) : ''}
        ${fiscalBtn('Criar pedido', `data-new-order ${ready ? '' : 'disabled'}`, 'primary')}
      </div></div>${serverNotice}${guidance ? `<p class="muted">${guidance}</p>` : ''}`
    + fiscalTable(['Pedido', 'Loja', 'Cadastro', 'Itens', 'Total', 'Notas fiscais', 'Ações'],
      orders.map(o => `<tr><td class="mono">${esc(o.order_number)}</td><td><b>${esc(o.loja ?? 'Venda direta (sem loja)')}</b><br><span class="muted">${esc(o.razao)}</span></td><td>${fmtDT(o.synced_at)}</td><td>${o.items}</td><td>${brl(o.total)}</td>
        <td>${o.notas.map(n => `<div>${NFE_TAG(n)} <span class="muted">${n.ambiente === 1 ? 'Produção' : 'Homologação'}</span></div>`).join('') || '<span class="tag neutral">A emitir</span>'}</td>
        <td><div class="row">
          ${serverSupportsStores && o.editavel ? fiscalBtn('Editar', `data-manual-edit="${o.id}"`, 'small') : ''}
          ${issue(o) ? fiscalBtn('Prévia / Emitir NF-e', `data-manual-preview="${o.id}"`, 'small primary') : ''}
          ${notes(o).map(n => fiscalBtn(n.status === 'processando' ? 'Consultar NF-e' : `NF-e ${n.numero} ${n.ambiente === 2 ? '(teste)' : ''}`, `data-manual-doc="${o.id}|${n.id}"`, 'small')).join('')}
        </div></td></tr>`).join(''), 'Nenhum pedido manual cadastrado.');
  const createStore = main.querySelector('[data-new-physical-store]');
  if (createStore) createStore.onclick = () => fiscalCreatePhysicalStore(activeEmitters);
  main.querySelector('[data-new-order]').onclick = () => fiscalManualEditor(stores);
  main.querySelectorAll('[data-manual-edit]').forEach(b => { b.onclick = async () => {
    const id = Number(b.dataset.manualEdit);
    b.disabled = true;
    try { await fiscalManualEditor(stores, id, await api('/api/fiscal/manuais/' + id)); }
    catch (e) { toast(e.message, 'err'); } finally { b.disabled = false; }
  }; });
  main.querySelectorAll('[data-manual-preview]').forEach(b => { b.onclick = async () => {
    const o = orders.find(row => row.id === Number(b.dataset.manualPreview));
    b.disabled = true;
    try { await nfeModal(o.id, o.notas.find(n => n.ambiente === o.ambiente)); }
    finally { b.disabled = false; }
  }; });
  main.querySelectorAll('[data-manual-doc]').forEach(b => { b.onclick = () => {
    const [id, docId] = b.dataset.manualDoc.split('|').map(Number);
    return nfeModal(id, orders.find(o => o.id === id).notas.find(n => n.id === docId));
  }; });
}

// Emitindo agora / Enviando ao marketplace: o retrato do momento, atualizado sozinho enquanto a aba está aberta.
async function fiscalAoVivo(panel, aba) {
  const passou = (iso, agora) => { const m = Math.max(0, Math.floor((new Date(agora) - new Date(iso)) / 60000)); return m < 1 ? 'agora' : m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} dia(s)`; };
  const pedido = i => `<td class="mono">${esc(i.pedido)}<br><span class="chan ${esc(i.platform)}">${esc(PLATFORM[i.platform] ?? i.platform)}</span></td><td>${esc(i.loja)}</td>`;
  const nota = i => `<td class="mono">${i.numero ? `<b>${i.numero}</b> <span class="muted">série ${i.serie}</span>` : '—'}</td><td>${i.valor == null ? '—' : brl(i.valor)}</td>`;
  const bloco = (titulo, g, cab, linha, vazio, dica = '') => `<h2 style="margin:18px 0 6px">${titulo} <span class="tag neutral">${g.total}</span></h2>${dica ? `<p class="muted">${dica}</p>` : ''}`
    + fiscalTable(cab, g.itens.map(linha).join(''), vazio) + (g.total > g.itens.length ? `<p class="muted">Mostrando ${g.itens.length} de ${g.total}.</p>` : '');
  const emitindo = d => bloco('Emitindo', d.emitindo, ['Pedido', 'Loja', 'Nota', 'Valor', 'Situação', 'Há'], i => `<tr>${pedido(i)}${nota(i)}
      <td>${i.detalhe ? `<span class="tag warn">Tentando de novo</span><div class="muted" style="max-width:360px">${esc(i.detalhe)}</div>` : '<span class="tag info">Emitindo</span>'}</td><td>${passou(i.desde, d.agora)}</td></tr>`, 'Nenhuma nota sendo emitida neste instante.')
    + bloco('Na fila', d.fila, ['Pedido', 'Loja', 'Esperando há'], i => `<tr>${pedido(i)}<td>${passou(i.desde, d.agora)}</td></tr>`, 'Nenhum pedido na fila.',
      'A fila anda depois de cada sincronização dos pedidos, até 20 notas por vez. É normal ficar alguns minutos parada.')
    + (d.revisar ? `<p style="margin-top:14px"><span class="tag err">${d.revisar}</span> pedido(s) pararam e precisam de revisão: abra a empresa em <a data-link href="${fiscalUrl('empresas')}">Empresas</a> e veja Loja Associada.</p>` : '');
  const envio = (d, selo) => i => `<tr>${pedido(i)}${nota(i)}<td>${selo(i)}${i.detalhe ? `<div class="muted" style="max-width:360px">${esc(i.detalhe)}</div>` : ''}</td><td>${passou(i.desde, d.agora)}</td></tr>`;
  const cabEnvio = ['Pedido', 'Loja', 'Nota', 'Valor', 'Situação', 'Emitida há'];
  const enviando = d => bloco('Enviando', d.enviando, cabEnvio, envio(d, i => i.envio === 'enviando' ? '<span class="tag info">Enviando</span>' : '<span class="tag warn">Esperando a vez</span>'),
      'Nenhuma nota esperando envio.', 'A Shopee só aceita a nota 5 minutos depois de autorizada; o envio sai sozinho.')
    + (d.confirmar.total ? bloco('Aguardando confirmação do marketplace', d.confirmar, cabEnvio, envio(d, () => '<span class="tag warn">Aguardando confirmação</span>'), '') : '')
    + (d.falhas.total ? bloco('Falha no envio', d.falhas, cabEnvio, envio(d, () => '<span class="tag err">Falhou</span>'), '') : '')
    + `<p class="muted" style="margin-top:14px">${d.enviadasUltimaHora} nota(s) aceitas pelos marketplaces na última hora.</p>`;
  panel.innerHTML = '<p class="muted" data-vivo-hora role="status">Carregando…</p><div data-vivo></div>';
  const hora = panel.querySelector('[data-vivo-hora]'); const corpo = panel.querySelector('[data-vivo]');
  let ultima = '';
  const volta = async () => {
    if (!panel.isConnected) return;
    try {
      const d = await api('/api/fiscal/emitindo');
      if (!panel.isConnected) return;
      const html = aba === 'emitindo' ? emitindo(d) : enviando(d);
      if (html !== ultima) { corpo.innerHTML = html; ultima = html; }
      hora.textContent = `Atualiza sozinha a cada 5 segundos · última às ${new Date(d.agora).toLocaleTimeString('pt-BR', { timeZone: TZ })}`;
    } catch (e) {
      if (e.status === 404 && e.data?.error === 'ROTA') { hora.textContent = 'Esta aba começa a funcionar depois que o servidor do Checkout for reiniciado.'; return; }
      hora.textContent = `Não consegui atualizar agora (${e.message}). Tentando de novo…`;
    }
    setTimeout(volta, 5000);
  };
  await volta();
}

// Notas emitidas: todas as NF-e geradas pelo Checkout, com filtro por período, ambiente, situação e busca.
async function fiscalIssuedNotes(main, q) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
  const mes = new Date(Date.now() - 30 * 864e5).toLocaleDateString('sv-SE', { timeZone: TZ });
  const f = { de: q.get('de') ?? mes, ate: q.get('ate') ?? hoje, ambiente: q.get('ambiente') ?? '', status: q.get('status') ?? '', q: q.get('q') ?? '' };
  const notas = await api('/api/fiscal/notas?' + new URLSearchParams(f));
  const autorizadas = notas.filter(n => n.status === 'autorizada' && n.finalidade !== 'devolucao');
  const adm = can('administrador');
  const devolvivel = n => adm && n.finalidade !== 'devolucao' && n.status === 'autorizada' && !n.devolvidaPor;
  const situacoes = [['', 'Todas'], ['autorizada', 'Autorizadas'], ['cancelada', 'Canceladas'], ['processando', 'Processando'], ['rejeitada', 'Rejeitadas'], ['erro', 'Com erro'], ['denegada', 'Denegadas']];
  main.innerHTML = `<form class="row" data-notas-filtro style="flex-wrap:wrap;align-items:flex-end;gap:10px;margin-bottom:12px">
      <label class="f">De<input type="date" name="de" value="${esc(f.de)}"></label>
      <label class="f">Até<input type="date" name="ate" value="${esc(f.ate)}"></label>
      ${fiscalSelect('ambiente', 'Ambiente', f.ambiente, [['1', 'Produção'], ['2', 'Homologação (teste)']], 'Todos')}
      ${fiscalSelect('status', 'Situação', f.status, situacoes.slice(1), 'Todas')}
      <label class="f" style="flex:1;min-width:200px">Buscar<input name="q" value="${esc(f.q)}" placeholder="Nº da nota, chave ou nº do pedido"></label>
      ${fiscalBtn('Filtrar', '', 'primary')}
    </form>
    <div class="row" style="justify-content:flex-end;margin-bottom:8px">${adm ? fiscalBtn('Emitir devolução', 'data-devolver disabled', 'primary') : ''}</div>
    <p class="muted">${notas.length} nota(s)${notas.length === 500 ? ' (mostrando as 500 mais recentes; filtre para ver outras)' : ''} · ${autorizadas.length} autorizada(s) somando ${brl(autorizadas.reduce((s, n) => s + Number(n.valor ?? 0), 0))}</p>`
    + fiscalTable([adm ? '<input type="checkbox" data-dev-all title="Selecionar todas que podem ser devolvidas" aria-label="Selecionar todas">' : '', 'Nota', 'Emitida em', 'Pedido', 'Loja / empresa', 'Valor', 'Situação', 'Ações'],
      notas.map(n => `<tr><td>${devolvivel(n) ? `<input type="checkbox" data-dev="${n.id}" aria-label="Selecionar NF-e ${n.numero}">` : ''}</td><td class="mono"><b>${n.numero}</b> <span class="muted">série ${n.serie}</span>
          ${n.finalidade === 'devolucao' ? `<br><span class="tag info">Devolução da NF-e ${esc(n.refNumero ?? '')}</span>` : n.devolvidaPor ? `<br><span class="tag neutral">Devolvida (NF-e ${n.devolvidaPor})</span>` : ''}</td><td>${fmtDT(n.emitidaEm)}</td>
        <td class="mono">${esc(n.pedido)}<br><span class="chan ${esc(n.platform)}">${esc(n.manual ? 'Manual' : PLATFORM[n.platform] ?? n.platform)}</span></td>
        <td><b>${esc(n.loja)}</b><br><span class="muted">${esc(n.razao)}</span></td><td>${brl(n.valor)}</td>
        <td>${NFE_TAG(n)}<br><span class="muted">${n.ambiente === 1 ? 'Produção' : 'Homologação'}</span>${['rejeitada', 'erro', 'denegada'].includes(n.status) && n.motivo ? `<div class="muted" style="max-width:260px">${esc(n.motivo)}</div>` : ''}</td>
        <td><div class="row">${['autorizada', 'processando'].includes(n.status) ? fiscalBtn('Abrir', `data-nota="${n.id}"`, 'small') : ''}
          ${['autorizada', 'cancelada'].includes(n.status) ? `<a class="btn small" href="/api/nfe/${n.id}/xml">XML</a>` : ''}
          ${n.status === 'autorizada' ? `<a class="btn small" target="_blank" href="/api/nfe/${n.id}/danfe">DANFE</a>` : ''}</div></td></tr>`).join(''),
      'Nenhuma nota emitida neste filtro.');
  main.querySelector('[data-notas-filtro]').onsubmit = ev => {
    ev.preventDefault();
    const p = Object.fromEntries([...new FormData(ev.target)].filter(([, v]) => v !== ''));
    go('/fiscal?' + new URLSearchParams({ aba: 'notas', ...p }));
  };
  const marcadas = () => [...main.querySelectorAll('[data-dev]:checked')].map(c => Number(c.dataset.dev));
  const btnDev = main.querySelector('[data-devolver]');
  const atualiza = () => { if (btnDev) { const n = marcadas().length; btnDev.disabled = !n; btnDev.textContent = n ? `Emitir devolução (${n})` : 'Emitir devolução'; } };
  main.querySelectorAll('[data-dev]').forEach(c => { c.onchange = atualiza; });
  const todas = main.querySelector('[data-dev-all]');
  if (todas) todas.onchange = () => { main.querySelectorAll('[data-dev]').forEach(c => { c.checked = todas.checked; }); atualiza(); };
  if (btnDev) btnDev.onclick = () => fiscalDevolucaoLote(marcadas());
  main.querySelectorAll('[data-nota]').forEach(b => { b.onclick = () => {
    const n = notas.find(x => x.id === Number(b.dataset.nota));
    return nfeModal(n.orderId, n);
  }; });
}

// Aba Devoluções: escolher várias vendas de uma vez (pelo período ou colando os números) e emitir a devolução pelo Checkout.
let fiscalDevNumeros = ''; // números colados, guardados só enquanto a página está aberta
const DEV_PREVIA = 100; // o servidor confere até 100 por chamada
const DEV_LOTE = 20; // emissão: lotes curtos, para mostrar o andamento e poder parar
async function fiscalReturns(main, q) {
  const hoje = new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
  const mes = new Date(Date.now() - 30 * 864e5).toLocaleDateString('sv-SE', { timeZone: TZ });
  const f = { de: q.get('de') ?? mes, ate: q.get('ate') ?? hoje, ver: q.get('ver') ?? 'devolver', loja: q.get('loja') ?? '' };
  const numeros = fiscalDevNumeros.split(/[\s,;]+/).filter(Boolean);
  const { notas, naoAchados, semXml = [] } = await api('/api/fiscal/devolucoes/lista', { method: 'POST', body: { de: f.de, ate: f.ate, numeros } });
  const adm = can('administrador');
  const viva = n => ['autorizada', 'processando'].includes(n.devolucao?.status);
  const canal = n => n.importada ? 'Importada' : n.manual ? 'Manual' : PLATFORM[n.platform] ?? n.platform;
  const nomeLoja = n => `${canal(n)} · ${n.loja}`;
  const lojas = [...new Set(notas.map(nomeLoja))].sort();
  const daLoja = notas.filter(n => !f.loja || nomeLoja(n) === f.loja);
  const grupos = { devolver: daLoja.filter(n => !viva(n) && n.externa?.situacao !== 'devolvida'), devolvidas: daLoja.filter(n => viva(n) || n.externa?.situacao === 'devolvida') };
  const ver = f.ver === 'devolvidas' ? 'devolvidas' : 'devolver'; const escolher = ver === 'devolver';
  const url = o => '/fiscal?' + new URLSearchParams({ aba: 'devolucoes', ...f, ...o });
  // Por página: números colados aparecem sempre juntos, já marcados
  const porPag = numeros.length ? 500 : [100, 300, 500].includes(store.get('dev_por_pagina', 500)) ? store.get('dev_por_pagina', 500) : 500;
  const paginas = Math.max(1, Math.ceil(grupos[ver].length / porPag));
  const pag = Math.min(paginas, Math.max(1, Number(q.get('pag')) || 1));
  const lista = grupos[ver].slice((pag - 1) * porPag, pag * porPag);
  const passo = (n, txt) => n < 1 || n > paginas ? `<span class="btn small" aria-disabled="true" style="opacity:.45">${txt}</span>` : `<a class="btn small" href="${esc(url({ pag: n }))}" data-link>${txt}</a>`;
  const navPag = numeros.length ? '' : `<div class="row devpag"><label>Por página <select data-dev-por>${[100, 300, 500].map(n => `<option ${n === porPag ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
    ${paginas > 1 ? `${passo(pag - 1, '‹ Anterior')}<span>Página <b>${pag}</b> de ${paginas}</span>${passo(pag + 1, 'Próxima ›')}` : ''}</div>`;
  main.innerHTML = `<form data-dev-filtro class="card devfiltro">
        <label class="f">De<input type="date" name="de" value="${esc(f.de)}" ${numeros.length ? 'disabled' : ''}></label>
        <label class="f">Até<input type="date" name="ate" value="${esc(f.ate)}" ${numeros.length ? 'disabled' : ''}></label>
        ${fiscalSelect('loja', 'Loja', f.loja, lojas.map(l => [l, l]), 'Todas')}
        <label class="f numeros">Vários pedidos de uma vez<textarea name="numeros" rows="2" placeholder="Cole aqui os números dos pedidos ou das notas, um por linha">${esc(fiscalDevNumeros)}</textarea></label>
        <div class="row">${fiscalBtn('Buscar', '', 'primary')}${numeros.length ? fiscalBtn('Limpar', 'type="button" data-dev-limpar') : ''}</div></form>
    ${numeros.length ? `<p class="muted">Buscando ${numeros.length} número(s) em qualquer data.</p>` : ''}
    ${naoAchados.length ? `<div class="notice"><b>${naoAchados.length} número(s) sem venda autorizada no Checkout:</b> <span class="mono">${esc(naoAchados.join(', '))}</span><br>Se a nota saiu por outro sistema, use <b>Importar notas</b> com o XML ou o ZIP.</div>` : ''}
    ${semXml.length ? `<div class="notice"><b>${semXml.length} venda(s) estão na planilha, mas falta o XML:</b>${semXml.map(x => `<div class="mono">${esc(x.pedido)} · ${esc(x.pedidoUp ?? '')} · NF-e ${x.numero} série ${x.serie}${x.problema ? ` — <b>${esc(x.problema)}</b>` : ''}</div>`).join('')}</div>` : ''}
    <div class="tabsbar"><nav class="tabs" aria-label="Devoluções">${fiscalTab(url({ ver: 'devolver' }), 'Para devolver', escolher, grupos.devolver.length)}${fiscalTab(url({ ver: 'devolvidas' }), 'Devolvidas', !escolher, grupos.devolvidas.length)}</nav>${fiscalBtn('Importar notas', 'type="button" data-dev-importar title="XML ou ZIP das notas de venda de outro sistema, ou a planilha de notas do UpSeller (.xlsx)"')}<input type="file" data-dev-xml accept=".xml,.zip,.xlsx" multiple hidden></div>
    ${notas.length === 500 ? '<p class="muted">Mostrando as 500 vendas mais recentes. Diminua o período para ver outras.</p>' : ''}
    ${navPag}
    ${escolher ? `<div class="selbar"><b data-dev-soma aria-live="polite"></b>
      <div class="row">${adm ? fiscalBtn('Emitir devolução', 'data-devolver disabled', 'primary') : ''}</div></div>` : ''}`
    + fiscalTable([...(escolher ? ['<input type="checkbox" data-dev-all title="Selecionar todas desta página" aria-label="Selecionar todas desta página">'] : []), 'Pedido', 'Loja / empresa', 'Nota de venda', 'Emitida em', '<span class="num">Valor</span>', 'Devolução'],
      lista.map(n => `<tr>${escolher ? `<td>${n.bloqueio ? '' : `<input type="checkbox" data-dev="${n.id}" aria-label="Selecionar pedido ${esc(n.pedido)}">`}</td>` : ''}
        <td class="mono"><b>${esc(n.pedido)}</b><br>${n.externa?.pedidoUp ? `<span class="muted">${esc(n.externa.pedidoUp)}</span><br>` : ''}<span class="chan ${esc(n.platform)}">${esc(canal(n))}</span></td>
        <td><b>${esc(n.loja)}</b><br><span class="muted">${esc(n.razao)}</span></td>
        <td class="mono">${n.numero} <span class="muted">série ${n.serie}</span>${n.ambiente === 1 ? '' : '<br><span class="tag neutral">Homologação</span>'}</td>
        <td>${fmtDT(n.emitidaEm)}</td><td class="num">${brl(n.valor)}</td>
        <td>${!n.devolucao && n.bloqueio ? `<span class="tag ${n.externa.situacao === 'devolvida' ? 'ok' : 'warn'}">${n.externa.situacao === 'devolvida' ? 'Outro sistema' : n.externa.situacao === 'cancelada' ? 'Cancelada' : 'Conferir'}</span><div class="muted" style="max-width:260px">${esc(n.bloqueio)}</div>` : !n.devolucao ? '<span class="muted">—</span>' : n.devolucao.status === 'autorizada' ? `<span class="tag ok">NF-e ${n.devolucao.numero}</span><div class="row"><a class="btn small" href="/api/nfe/${n.devolucao.id}/xml">XML</a><a class="btn small" target="_blank" href="/api/nfe/${n.devolucao.id}/danfe">DANFE</a></div>`
          : n.devolucao.status === 'processando' ? `<span class="tag info">Processando</span>${adm ? `<br>${fiscalBtn('Consultar', `data-dev-consultar="${n.id}"`, 'small')}` : ''}`
          : `<span class="tag err">Última tentativa: ${esc(n.devolucao.status)}</span><div class="muted" style="max-width:260px">${esc(n.devolucao.motivo ?? '')}</div>`}</td></tr>`).join(''),
      escolher ? 'Nenhuma venda para devolver neste filtro.' : 'Nenhuma devolução neste filtro.');
  main.querySelector('[data-dev-filtro]').onsubmit = ev => {
    ev.preventDefault(); const d = fiscalForm(ev.target); fiscalDevNumeros = String(d.numeros ?? '').trim();
    go('/fiscal?' + new URLSearchParams({ aba: 'devolucoes', de: d.de ?? f.de, ate: d.ate ?? f.ate, ver, loja: fiscalDevNumeros && !numeros.length ? '' : d.loja }));
  };
  const por = main.querySelector('[data-dev-por]');
  if (por) por.onchange = () => { store.set('dev_por_pagina', Number(por.value)); if (q.get('pag')) go(url({})); else render(); };
  const arquivos = main.querySelector('[data-dev-xml]'); const btnXml = main.querySelector('[data-dev-importar]');
  btnXml.onclick = () => arquivos.click();
  arquivos.onchange = async () => {
    const fs = [...arquivos.files]; arquivos.value = '';
    if (!fs.length) return;
    btnXml.disabled = true;
    try { await fiscalImportarXml(fs); } finally { btnXml.disabled = false; }
  };
  const limpar = main.querySelector('[data-dev-limpar]');
  if (limpar) limpar.onclick = () => { fiscalDevNumeros = ''; go(url({ loja: '' })); };
  main.querySelectorAll('[data-dev-consultar]').forEach(b => { b.onclick = () => fiscalDevolucaoLote([Number(b.dataset.devConsultar)]); });
  if (!escolher) return;
  const caixas = [...main.querySelectorAll('[data-dev]')]; const todas = main.querySelector('[data-dev-all]');
  const btnDev = main.querySelector('[data-devolver]');
  const marcadas = () => caixas.filter(c => c.checked).map(c => Number(c.dataset.dev));
  const atualiza = () => {
    const ids = marcadas(); const total = lista.filter(n => ids.includes(n.id)).reduce((s, n) => s + Number(n.valor ?? 0), 0);
    main.querySelector('[data-dev-soma]').textContent = ids.length ? `${ids.length} selecionado(s) · ${brl(total)}` : 'Selecione os pedidos';
    if (btnDev) btnDev.disabled = !ids.length;
    todas.checked = !!ids.length && ids.length === caixas.length; todas.indeterminate = !!ids.length && ids.length < caixas.length;
  };
  let ultima = null; // Shift + clique marca o intervalo
  caixas.forEach((c, i) => { c.onclick = ev => {
    if (ev.shiftKey && ultima != null) for (let k = Math.min(i, ultima); k <= Math.max(i, ultima); k++) caixas[k].checked = c.checked;
    ultima = i; atualiza();
  }; });
  todas.onclick = () => { caixas.forEach(c => { c.checked = todas.checked; }); atualiza(); };
  if (btnDev) btnDev.onclick = () => fiscalDevolucaoLote(marcadas());
  if (numeros.length) caixas.forEach(c => { c.checked = true; }); // quem colou a lista quer todos
  atualiza();
}

// Abre um .zip no navegador: [{ nome, buf }] só dos .xml. Sem biblioteca: índice do fim do arquivo + descompressão nativa.
const ZIP_MAX = { arquivos: 3000, xml: 1_500_000 };
async function lerZip(file, quer = /\.xml$/i, max = ZIP_MAX.xml) {
  const ruim = () => { throw new Error('Não consegui abrir este ZIP. Compacte de novo ou selecione os XMLs.'); };
  const b = new Uint8Array(await file.arrayBuffer()); const v = new DataView(b.buffer);
  let fim = b.length - 22; while (fim >= 0 && v.getUint32(fim, true) !== 0x06054b50) fim--;
  if (fim < 0) ruim();
  const total = v.getUint16(fim + 10, true); let p = v.getUint32(fim + 16, true); const out = [];
  if (total > ZIP_MAX.arquivos) throw new Error(`ZIP com mais de ${ZIP_MAX.arquivos} arquivos. Divida em partes.`);
  for (let i = 0; i < total; i++) {
    if (p + 46 > b.length || v.getUint32(p, true) !== 0x02014b50) ruim();
    const cifrado = v.getUint16(p + 8, true) & 1, metodo = v.getUint16(p + 10, true), comp = v.getUint32(p + 20, true), tam = v.getUint32(p + 24, true);
    const nNome = v.getUint16(p + 28, true), local = v.getUint32(p + 42, true);
    const nome = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nNome));
    p += 46 + nNome + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (!quer.test(nome) || nome.startsWith('__MACOSX/')) continue;
    const curto = nome.split('/').pop();
    if (cifrado) throw new Error('ZIP com senha: tire a senha e tente de novo.');
    if (tam > max || ![0, 8].includes(metodo) || local + 30 > b.length) { out.push({ nome: curto, erro: 'Arquivo inválido dentro do ZIP.' }); continue; }
    const ini = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true); const dados = b.subarray(ini, ini + comp);
    try {
      const buf = metodo ? await new Response(new Blob([dados]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer() : dados.slice().buffer;
      if (buf.byteLength !== tam) throw new Error();
      out.push({ nome: curto, buf });
    } catch { out.push({ nome: curto, erro: 'Arquivo corrompido dentro do ZIP.' }); }
  }
  if (!out.length) throw new Error('Nenhum arquivo aproveitável aqui dentro.');
  return out;
}

// Planilha de notas do UpSeller (.xlsx). Só saem daqui as colunas do índice: nome, destinatário e CEP do cliente não são enviados.
const PLAN_COL = { cnpj: 'CNPJ', serie: 'Nº de Série', numero: 'Nº da NF-e', tipo: 'Tipo', estado: 'Estado', pedido: 'Nº de Pedido da Plataforma', pedidoUp: 'Nº de Pedido', loja: 'Nome da Loja', chave: 'Chave', valor: 'Valor da Nota Fiscal', data: 'Data' };
async function lerPlanilhaNotas(file) {
  const partes = await lerZip(file, /^xl\/(sharedStrings|worksheets\/sheet1)\.xml$/i, 200_000_000);
  if (partes.some(p => p.erro)) throw new Error('Planilha corrompida. Exporte de novo.');
  const texto = n => new TextDecoder().decode(partes.find(p => p.nome.toLowerCase() === n)?.buf ?? new ArrayBuffer(0));
  const limpo = s => s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[\da-f]+);/gi, (m, e) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e.toLowerCase()] ?? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
  const junta = s => limpo([...s.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)].map(m => m[1]).join(''));
  const comuns = [...texto('sharedstrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => junta(m[1]));
  let colunas = null; const linhas = [];
  for (const [, row] of texto('sheet1.xml').matchAll(/<row[\s>]([\s\S]*?)<\/row>/g)) {
    const cel = {};
    for (const [, atr, dentro] of row.matchAll(/<c\s([^>]*[^/>])>([\s\S]*?)<\/c>/g)) {
      const col = /\br="([A-Z]+)/.exec(atr)?.[1]; const t = /\bt="(\w+)"/.exec(atr)?.[1]; const v = /<v>([^<]*)<\/v>/.exec(dentro)?.[1] ?? '';
      cel[col] = t === 'inlineStr' ? junta(dentro) : t === 's' ? comuns[Number(v)] ?? '' : limpo(v);
    }
    if (!colunas) {
      const achadas = Object.fromEntries(Object.entries(cel).map(([c, nome]) => [String(nome).trim(), c]));
      const falta = Object.values(PLAN_COL).filter(n => !achadas[n]);
      if (falta.length) throw new Error(`Não é a planilha de notas do UpSeller. Falta a coluna: ${falta.join(', ')}.`);
      colunas = Object.fromEntries(Object.entries(PLAN_COL).map(([k, n]) => [k, achadas[n]]));
    } else linhas.push(Object.fromEntries(Object.entries(colunas).map(([k, c]) => [k, cel[c] ?? ''])));
  }
  if (!linhas.length) throw new Error('A planilha está vazia.');
  return linhas;
}
async function fiscalImportarPlanilhas(files) {
  const res = [];
  for (const f of files) {
    const r = { nome: f.name, recusadas: {}, tot: {} }; res.push(r);
    try {
      toast(`Lendo ${f.name}…`, 'info');
      const linhas = await lerPlanilhaNotas(f); r.ultima = linhas.map(l => l.data).sort().at(-1);
      for (let i = 0; i < linhas.length; i += 2000) {
        const p = await api('/api/fiscal/devolucoes/planilha', { method: 'POST', body: { linhas: linhas.slice(i, i + 2000) } });
        for (const [m, n] of Object.entries(p.recusadas)) r.recusadas[m] = (r.recusadas[m] ?? 0) + n;
        if (linhas.length > 2000) toast(`${f.name}: ${Math.min(i + 2000, linhas.length)} de ${linhas.length} linhas`, 'info');
      }
      r.chaves = linhas.filter(l => l.tipo === 'normal').map(l => l.chave);
    } catch (e) { r.erro = e.message; }
  }
  for (const r of res) if (r.chaves) try { // só depois de todas gravadas: a devolução pode estar em outra planilha
    for (let i = 0; i < r.chaves.length; i += 2000) for (const [k, n] of Object.entries(await api('/api/fiscal/devolucoes/planilha/resumo', { method: 'POST', body: { chaves: r.chaves.slice(i, i + 2000) } }))) r.tot[k] = (r.tot[k] ?? 0) + n;
  } catch (e) { r.erro = `Linhas gravadas, mas o resumo falhou: ${e.message}`; }
  const num = n => Number(n ?? 0).toLocaleString('pt-BR');
  return res.map(r => `<h4 style="margin:14px 0 6px">${esc(r.nome)}</h4>${r.erro ? `<div class="notice">${esc(r.erro)}</div>` : `<p><b>${num(r.tot.vendas)}</b> venda(s) lida(s), até ${esc(String(r.ultima).slice(0, 10).split('-').reverse().join('/'))}: <b>${num(r.tot.devolvidas)}</b> já devolvida(s) · <b>${num(r.tot.livres)}</b> sem devolução na planilha${r.tot.conferir ? ` · <b>${num(r.tot.conferir)}</b> para conferir` : ''}${r.tot.canceladas ? ` · <b>${num(r.tot.canceladas)}</b> cancelada(s)` : ''}.</p>
    ${r.tot.semXml ? `<p class="muted">${num(r.tot.semXml)} das sem devolução ainda não têm o XML no Checkout.</p>` : ''}`}
    ${Object.entries(r.recusadas).map(([m, n]) => `<div class="notice">${num(n)} linha(s) fora: ${esc(m)}.</div>`).join('')}`).join('')
    + '<p class="muted">A planilha mostra o que já foi devolvido e o número do pedido na loja. Ela não tem os produtos nem os impostos: para emitir uma devolução, importe também o XML (ou o ZIP) daquela venda.</p>';
}

// Importa XMLs (soltos ou em .zip) de venda de outro sistema em lotes, mostra o resultado e abre a lista das notas importadas.
async function fiscalImportarXml(todosArquivos) {
  const planilhas = todosArquivos.filter(f => /\.xlsx$/i.test(f.name)); const files = todosArquivos.filter(f => !planilhas.includes(f));
  const planHtml = planilhas.length ? await fiscalImportarPlanilhas(planilhas) : '';
  if (!files.length) {
    await modal(`<h3>Importar planilha</h3>${planHtml}<div class="row" style="justify-content:flex-end;margin-top:14px">${fiscalBtn('Fechar', 'data-close', 'primary')}</div>`);
    return render();
  }
  const res = []; const notas = []; const cancelamentos = [];
  toast('Lendo os arquivos…', 'info');
  for (const f of files) {
    let itens;
    try {
      itens = /\.zip$/i.test(f.name) ? await lerZip(f) : f.size > ZIP_MAX.xml ? [{ nome: f.name, erro: 'Arquivo grande demais para uma NF-e.' }] : [{ nome: f.name, buf: await f.arrayBuffer() }];
    } catch (e) { itens = [{ nome: f.name, erro: e.message }]; }
    for (const { nome, buf, erro } of itens) {
      if (erro) { res.push({ nome, ok: false, erro }); continue; }
      const latin = /encoding=["'](iso-8859-1|windows-1252)/i.test(new TextDecoder('latin1').decode(buf.slice(0, 200)));
      const a = { nome, xml: new TextDecoder(latin ? 'latin1' : 'utf-8').decode(buf) };
      (/<procEventoNFe[\s>]/.test(a.xml.slice(0, 500)) ? cancelamentos : notas).push(a); // eventos por último: a nota precisa já ter entrado
    }
  }
  const todos = [...notas, ...cancelamentos];
  for (let i = 0; i < todos.length;) {
    const parte = []; let tam = 0;
    while (i < todos.length && parte.length < 50 && (!parte.length || tam + todos[i].xml.length < 1_500_000)) { tam += todos[i].xml.length; parte.push(todos[i++]); }
    try { res.push(...await api('/api/fiscal/devolucoes/importar', { method: 'POST', body: { arquivos: parte } })); }
    catch (e) { res.push(...parte.map(a => ({ nome: a.nome, ok: false, erro: e.message }))); }
    if (todos.length > 50) toast(`Importando… ${i} de ${todos.length}`, 'info');
  }
  const canceladas = new Set(res.filter(r => r.cancelada).map(r => r.chave));
  const boas = res.filter(r => r.ok && !r.cancelada); const novas = boas.filter(r => !r.jaExistia).length;
  const motivos = new Map(); for (const r of res) if (!r.ok) motivos.set(r.erro, [...(motivos.get(r.erro) ?? []), r.nome]);
  const ruins = res.filter(r => !r.ok).length;
  await modal(`<h3>Importar XML</h3><p><b>${novas}</b> nota(s) importada(s)${boas.length > novas ? ` · ${boas.length - novas} já estava(m) no Checkout` : ''}${canceladas.size ? ` · ${canceladas.size} cancelada(s), fora da lista` : ''}${ruins ? ` · <b>${ruins}</b> arquivo(s) não entrou(aram)` : ''}.</p>
    ${ruins ? fiscalTable(['Motivo', 'Arquivos'], [...motivos].sort((a, b) => b[1].length - a[1].length).map(([m, nomes]) => `<tr><td>${esc(m)}</td><td><b>${nomes.length}</b><div class="muted mono" style="word-break:break-all">${esc(nomes.slice(0, 3).join(', '))}${nomes.length > 3 ? '…' : ''}</div></td></tr>`).join(''), '') : ''}
    ${boas.length ? '<p class="muted">Importar não emite nada. As notas ficam em Para devolver; antes de emitir a devolução, o Checkout confere na SEFAZ se a venda não foi cancelada. Se ela já foi devolvida por outro sistema, ele só sabe pela planilha de notas do UpSeller (importe no mesmo botão).</p>' : ''}
    ${planHtml}<div class="row" style="justify-content:flex-end;margin-top:14px">${fiscalBtn('Fechar', 'data-close', 'primary')}</div>`);
  const vivas = boas.filter(r => !canceladas.has(r.chave));
  if (!vivas.length) return render();
  const q = { aba: 'devolucoes', ver: 'devolver' };
  if (vivas.length <= DEV_PREVIA) fiscalDevNumeros = [...new Set(vivas.map(r => r.chave))].join('\n'); // poucas: já abre marcadas
  else { // muitas: mostra o período delas, sem marcar nada
    const dias = vivas.map(r => new Date(r.emitidaEm).toLocaleDateString('sv-SE', { timeZone: TZ })).sort();
    fiscalDevNumeros = ''; q.de = dias[0]; q.ate = dias.at(-1);
  }
  const url = '/fiscal?' + new URLSearchParams(q);
  if (location.pathname + location.search === url) render(); else go(url);
}

// Envia as devoluções em lotes, um depois do outro. Para se o usuário pedir, se um lote inteiro falhar ou se a resposta não vier.
async function fiscalDevolucaoEnviar(prontas, producao) {
  const res = []; let aviso = '', parar = false, fechar, raiz;
  const janela = modal(`<h3>Emitindo devoluções</h3><p data-dev-anda aria-live="polite"></p><progress max="${prontas.length}" value="0" style="width:100%"></progress>
    <p class="muted">Deixe esta página aberta até terminar.</p>
    <div class="row" style="justify-content:flex-end;margin-top:14px">${fiscalBtn('Parar depois deste lote', 'type="button" data-dev-parar')}</div>`, { onOpen(root, close) {
    fechar = close; raiz = root;
    root.querySelector('[data-dev-parar]').onclick = ev => { parar = true; ev.target.disabled = true; ev.target.textContent = 'Parando…'; };
  } });
  janela.then(() => { parar = true; }); // Esc também para
  const segura = ev => { ev.preventDefault(); ev.returnValue = ''; };
  addEventListener('beforeunload', segura);
  let i = 0;
  while (i < prontas.length && !parar) {
    const lote = prontas.slice(i, i + DEV_LOTE);
    const anda = raiz.querySelector('[data-dev-anda]'), barra = raiz.querySelector('progress');
    if (anda) anda.textContent = `Enviando ${i + 1} a ${i + lote.length} de ${prontas.length} · ${res.filter(r => r.ok && r.doc?.status === 'autorizada').length} autorizada(s)`;
    if (barra) barra.value = i;
    i += lote.length;
    try {
      const r = await api('/api/fiscal/devolucoes', { method: 'POST', body: { ids: lote.map(p => p.id), quantidade: lote.length, producao } });
      res.push(...r);
      if (i < prontas.length && !r.some(x => x.ok && ['autorizada', 'processando'].includes(x.doc?.status))) { aviso = 'Parei porque nenhuma nota do último lote foi autorizada. Veja o motivo abaixo antes de continuar.'; break; }
    } catch (e) {
      const recusado = e.status >= 400 && e.status < 500; // o servidor recusou antes de emitir
      res.push(...lote.map(p => ({ id: p.id, numero: p.numero, ok: false, erro: recusado ? e.message : 'Sem resposta do servidor: esta nota pode ter saído. Confira em Devolvidas antes de repetir.' })));
      if (e.status === 409) continue; // só este lote mudou desde a prévia
      aviso = recusado ? `Parei: ${e.message}` : 'Parei porque o servidor não respondeu. O último lote pode ter saído: confira em Devolvidas antes de repetir.'; break;
    }
  }
  removeEventListener('beforeunload', segura); fechar();
  if (i < prontas.length) aviso = `${aviso || 'Parado a seu pedido.'} ${prontas.length - i} nota(s) não foram enviadas e continuam em Para devolver.`;
  return { res, aviso };
}

// Devolução em massa: prévia (o que sai e o que está bloqueado) → confirmação → emissão uma a uma → resultado.
async function fiscalDevolucaoLote(ids) {
  const pv = [];
  if (ids.length > DEV_PREVIA) toast(`Conferindo ${ids.length} notas…`, 'info');
  try { for (let i = 0; i < ids.length; i += DEV_PREVIA) pv.push(...await api('/api/fiscal/devolucoes/previa', { method: 'POST', body: { ids: ids.slice(i, i + DEV_PREVIA) } })); } catch (e) { return toast(e.message, 'err'); }
  const prontas = pv.filter(p => p.ok);
  const bloqueadas = pv.filter(p => !p.ok);
  const producao = prontas.some(p => p.ambiente === 1);
  const total = prontas.reduce((s, p) => s + Number(p.valor ?? 0), 0);
  const ok = await modal(`<h3>Emitir devolução</h3>
    ${prontas.length ? `<p>${prontas.length} NF-e de devolução (entrada) somando ${brl(total)}, cada uma referenciando a nota de venda com os mesmos itens e valores.</p>
      ${producao ? '<div class="notice"><b>Produção:</b> as notas têm valor fiscal e vão para a SEFAZ. Uma devolução autorizada só pode ser desfeita cancelando a própria devolução (prazo da SEFAZ).</div>' : '<p class="muted">Homologação (teste): sem valor fiscal.</p>'}` : '<p>Nenhuma das notas selecionadas pode ser devolvida agora.</p>'}
    ${fiscalTable(['Nota', 'Pedido', 'Valor', 'Situação'], pv.map(p => `<tr><td class="mono">${p.numero ?? '—'}</td><td class="mono">${esc(p.pedido ?? '')}</td><td>${brl(p.valor)}</td>
      <td>${p.ok ? '<span class="tag ok">Pronta</span>' : `<span class="tag err">Bloqueada</span><div class="muted" style="max-width:320px">${esc(p.problems.join(' '))}</div>`}</td></tr>`).join(''), '')}
    ${bloqueadas.length && prontas.length ? `<p class="muted">${bloqueadas.length} nota(s) bloqueada(s) ficam de fora.</p>` : ''}
    <form data-dev-confirm>${producao ? fiscalInput('producao', 'Digite DEVOLVER para confirmar em produção', '', 'required autocomplete="off"') : ''}
      <div class="row" style="justify-content:flex-end;margin-top:14px">${fiscalBtn('Cancelar', 'type="button" data-close')}${prontas.length ? fiscalBtn(`Emitir ${prontas.length} devolução(ões)`, '', 'primary') : ''}</div></form>`, {
    onOpen(root, close) {
      root.querySelector('[data-dev-confirm]').onsubmit = ev => {
        ev.preventDefault();
        const v = ev.target.elements.producao?.value ?? '';
        if (producao && v.trim().toUpperCase() !== 'DEVOLVER') return toast('Digite DEVOLVER para confirmar.', 'warn');
        close({ producao: v });
      };
    },
  });
  if (!ok || !prontas.length) return;
  const { res, aviso } = await fiscalDevolucaoEnviar(prontas, ok.producao);
  const saiu = r => r.ok && r.doc?.status === 'autorizada';
  const autorizadas = res.filter(saiu).length;
  res.sort((a, b) => saiu(a) - saiu(b)); // o que precisa de atenção vem primeiro
  await modal(`<h3>Resultado da devolução</h3><p>${autorizadas} de ${prontas.length} autorizada(s).</p>${aviso ? `<div class="notice">${esc(aviso)}</div>` : ''}
    ${fiscalTable(['Nota de venda', 'Devolução', 'Resultado'], res.map(r => `<tr><td class="mono">${r.numero ?? '—'}</td><td class="mono">${r.doc?.numero ?? '—'}</td>
      <td>${r.ok ? `${NFE_TAG(r.doc)}${r.doc?.status !== 'autorizada' && r.doc?.motivo ? `<div class="muted">${esc(r.doc.motivo)}</div>` : ''}` : `<span class="tag err">Não emitida</span><div class="muted" style="max-width:320px">${esc(r.erro)}</div>`}</td></tr>`).join(''), '')}
    <div class="row" style="justify-content:flex-end;margin-top:14px">${fiscalBtn('Fechar', 'data-close', 'primary')}</div>`);
  render();
}
