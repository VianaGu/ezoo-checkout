# Levar o Checkout para outro PC

São duas partes, guardadas separadas de propósito.

| Parte | O que tem | Como gerar | Pode ir para nuvem/e-mail? |
|---|---|---|---|
| **Programa** | código, dependências e o próprio Node.js, com a janela de instalação | `criar-instalador.ps1` | Sim, não tem senha nem token |
| **Dados** | pedidos, usuários e senhas, lojas liberadas, chaves dos apps, certificado A1 e a senha dele, notas emitidas. Os tokens das contas só vão se você pedir | `exportar-dados.ps1` | **Não.** Só pendrive ou pasta local |

## 1. No PC antigo

Abra o PowerShell na pasta do Checkout.

1. Gere o instalador (sai em `dist\Checkout-Instalador-<versão>.zip`, cerca de 90 MB):

   ```powershell
   powershell -ExecutionPolicy Bypass -File criar-instalador.ps1
   ```

   É um zip, e não um `.exe`, porque o Windows 11 (Controle Inteligente de Aplicativos) bloqueia `.exe` sem assinatura digital paga. A janela de instalação roda no PowerShell, que já é do Windows.

2. Só no dia da mudança, copie os dados para o pendrive (troque `E:\` pela letra do pendrive). Escolha uma das duas formas:

   - **Sem tokens (padrão, mais seguro):** os tokens do Mercado Livre, da Shopee e do UpSeller ficam de fora. No PC novo, reconecte cada conta em **Conexões**.

     ```powershell
     powershell -ExecutionPolicy Bypass -File exportar-dados.ps1 -Destino E:\
     ```

   - **Com tokens:** o PC novo já entra conectado, sem reconectar nada. É obrigatório desligar o PC antigo depois (passo 3).

     ```powershell
     powershell -ExecutionPolicy Bypass -File exportar-dados.ps1 -Destino E:\ -ComTokens
     ```

   Isso cria `E:\checkout-dados-AAAA-MM-DD-HHMM`, com `-com-tokens` no fim do nome quando leva os tokens. Dá para rodar com o servidor ligado. Nas duas formas, as chaves dos apps e o certificado A1 vão junto; os logins abertos não vão.

## 2. No PC novo

1. Copie o `Checkout-Instalador-<versão>.zip` para o PC novo. Se ele veio por download ou e-mail, antes de abrir: botão direito no zip > **Propriedades** > marque **Desbloquear** > OK.
2. Botão direito no zip > **Extrair tudo**. Abra a pasta extraída e dê dois cliques em **Instalar Checkout**.
3. Na janela que abre:
   - a pasta já vem preenchida (`%LOCALAPPDATA%\Programs\Checkout`), não precisa mexer;
   - marque **Ligar o servidor quando o Windows iniciar** se este PC for o servidor;
   - marque **Trazer os dados de outro PC** e escolha a pasta `checkout-dados-...` do pendrive;
   - clique em **Instalar**.

   Não precisa instalar Node.js nem baixar nada: vai tudo dentro do zip. O instalador cria o atalho "Checkout" na Área de Trabalho e no menu Iniciar e aparece em **Configurações > Aplicativos > Aplicativos instalados**, de onde dá para desinstalar. Sem dados, o sistema começa vazio, com os logins padrão.

   Na primeira vez que o servidor ligar, o Windows pode perguntar sobre o Firewall. Clique **Permitir** se outros PCs (estações) vão usar este servidor; senão, pode cancelar.

   Para atualizar o programa depois, rode um instalador novo por cima: os dados continuam.

   Alternativa sem janela (pelo zip do `empacotar.ps1`, que precisa do Node.js 24 instalado): descompacte e rode `powershell -ExecutionPolicy Bypass -File instalar.ps1 -Dados "E:\checkout-dados-AAAA-MM-DD-HHMM" -InicioAutomatico`.

4. Abra pelo atalho, entre com o seu login e confira **Notas fiscais** (o certificado deve aparecer) e **Conexões**:
   - cópia com tokens: as lojas aparecem conectadas;
   - cópia sem tokens: cada conta aparece com "Reconecte esta conta". Reconecte uma por uma e, no UpSeller, informe a chave de API de novo.

## 3. Desligue o PC antigo

Os tokens do Mercado Livre e da Shopee são renovados por quem estiver ligado. **Dois PCs ligados com os mesmos tokens derrubam a conexão um do outro.** Com a cópia sem tokens, reconectar as contas no PC novo já derruba as do antigo. No PC antigo:

```powershell
powershell -ExecutionPolicy Bypass -File inicio-automatico.ps1 -Remover
```

e feche a janela "Servidor Checkout".

## Estações (outros PCs do galpão)

As estações não precisam do pacote. Basta criar o atalho apontando para o servidor:

```powershell
powershell -ExecutionPolicy Bypass -File criar-atalho.ps1 -Estacao http://IP-DO-SERVIDOR:3000
```

## Observações

- O zip com dependências só funciona em Windows 64 bits com Node.js 24 (algumas peças são compiladas para isso). Em outro caso, o instalador baixa de novo com `npm ci`, e aí precisa de internet.
- Se o PC novo já tiver dados, o instalador pergunta antes de trocar (no `instalar.ps1`, ele para e pede `-Substituir`). Ao trocar, os dados antigos ficam guardados ao lado, renomeados.
- O certificado A1 vence. Quando renovar, suba o novo em **Notas fiscais** no PC que estiver em uso.
