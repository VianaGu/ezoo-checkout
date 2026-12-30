# Configura este PC como SERVIDOR do Checkout (o PC que guarda o banco e fala com as lojas).
# Faz tudo de uma vez, e pode ser rodado de novo sem estragar nada (so refaz o que faltar):
#   1. confere o programa (Node.js 24 e bibliotecas)
#   2. confere a pasta de dados (fora do OneDrive) e cria o certificado do QZ Tray que as estacoes usam
#   3. (uma permissao de administrador) libera a porta no Firewall do Windows para TODAS as redes
#      (Hamachi/Wi-Fi ficam como "Publica" e sem isso as estacoes nao conectam)
#   4. cria o atalho "Checkout" e, se quiser, liga o servidor sozinho quando o Windows entra
#   5. (se este PC tambem imprime etiqueta) instala o QZ Tray pelo "Configurar estacao"
#   6. liga o servidor, confere se responde e mostra os enderecos para configurar as estacoes
# Nao mexe em pedidos, lojas, tokens nem senhas.
# Uso: dois cliques em "Configurar servidor.cmd", ou
#   powershell -ExecutionPolicy Bypass -File configurar-servidor.ps1 [-ComImpressora|-SemImpressora] [-SemInicioAutomatico]
param([switch]$ComImpressora, [switch]$SemImpressora, [switch]$SemInicioAutomatico)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
function Passo($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Ok($t) { Write-Host $t -ForegroundColor Green }
function Aviso($t) { Write-Host $t -ForegroundColor Yellow }
function Falha($t) { Write-Host ''; Write-Host "[ERRO] $t" -ForegroundColor Red; Read-Host 'Enter para fechar'; exit 1 }
function Pergunta($t, $padrao) { $r = Read-Host "$t ($(if ($padrao) { 'S/n' } else { 's/N' }))"; if (-not $r) { return $padrao }; return $r -match '^[sS]' }

Write-Host 'CONFIGURAR SERVIDOR DO CHECKOUT' -ForegroundColor Green

# Configuracao local (.env): so le PORT e DATA_DIR
$envVars = @{}
$envFile = Join-Path $root '.env'
if (Test-Path $envFile) {
  foreach ($l in Get-Content $envFile) { if ($l -match '^\s*(PORT|DATA_DIR)\s*=\s*(.*?)\s*$') { $envVars[$Matches[1]] = $Matches[2].Trim('"', "'") } }
}
$porta = if ($envVars.PORT) { [int]$envVars.PORT } else { 3000 }
$dados = if ($envVars.DATA_DIR) { $envVars.DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'ezoo-checkout\data' }
$local = "http://localhost:$porta"
function Ligado { try { Invoke-RestMethod -Uri "$local/api/health" -TimeoutSec 3 | Out-Null; return $true } catch { return $false } }

# ---------------------------------------------------------------- 1. programa
Passo '1/6 Programa'
$node = Join-Path $root 'runtime\node.exe'
if (-not (Test-Path $node)) {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { Falha 'Node.js nao encontrado. Instale pelo instalador do Checkout ou o Node.js 24 LTS em https://nodejs.org e rode de novo.' }
  $node = $cmd.Source
}
$versao = (& $node -v).Trim()
if ([int]($versao.TrimStart('v').Split('.')[0]) -lt 24) { Falha "E preciso o Node.js 24 ou superior (este PC tem $versao)." }
Ok "Node.js $versao ($node)."
if (-not (Test-Path (Join-Path $root 'node_modules\@treeunfe\nfe'))) {
  $npm = Get-Command npm -ErrorAction SilentlyContinue
  if (-not $npm) { Falha 'Faltam as bibliotecas do programa (pasta node_modules) e o npm nao foi encontrado. Use o instalador do Checkout.' }
  Write-Host 'Instalando as bibliotecas do programa (npm ci)...'
  Push-Location $root; try { & $npm.Source ci --omit=dev; if ($LASTEXITCODE) { Falha 'O npm ci falhou (veja a mensagem acima).' } } finally { Pop-Location }
}
Ok 'Bibliotecas do programa presentes.'

# ---------------------------------------------------------------- 2. dados + certificado do QZ
Passo '2/6 Pasta de dados e certificado do QZ Tray'
if ($dados -match 'onedrive|dropbox|google drive|icloud') { Falha "A pasta de dados ($dados) esta numa pasta de nuvem: o banco pode corromper. Tire o DATA_DIR do .env ou aponte para fora da nuvem." }
New-Item -ItemType Directory -Force $dados | Out-Null
Ok "Dados em $dados$(if ((Test-Path (Join-Path $dados 'ezoo-marketplaces.db')) -or (Test-Path (Join-Path $dados 'ezoo-checkout.db'))) { ' (banco ja existe, mantido)' } else { ' (o banco e criado na primeira vez que o servidor ligar)' })."
$env:DATA_DIR = $dados
& $node (Join-Path $root 'tools\qz-certificado.mjs')
if ($LASTEXITCODE) { Falha 'Nao consegui criar o certificado do QZ Tray (precisa do openssl, que vem com o Git para Windows).' }

# ---------------------------------------------------------------- 3. firewall
Passo "3/6 Firewall (porta $porta, todas as redes)"
$regra = "eZoo Checkout $porta"
$existe = Get-NetFirewallRule -DisplayName $regra -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.Direction -eq 'Inbound' -and $_.Action -eq 'Allow' -and $_.Profile -eq 'Any' }
if ($existe) { Ok "Regra '$regra' ja existe para todas as redes." }
else {
  Aviso 'O Windows vai pedir permissao de administrador: clique em Sim.'
  $cmdFw = "Remove-NetFirewallRule -DisplayName '$regra' -ErrorAction SilentlyContinue; New-NetFirewallRule -DisplayName '$regra' -Direction Inbound -Protocol TCP -LocalPort $porta -Action Allow -Profile Any | Out-Null"
  try { $p = Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', $cmdFw -Verb RunAs -PassThru -WindowStyle Hidden; $p.WaitForExit() }
  catch { Falha 'Permissao de administrador recusada. Rode de novo e clique em Sim.' }
  if (Get-NetFirewallRule -DisplayName $regra -ErrorAction SilentlyContinue) { Ok "Regra '$regra' criada para todas as redes (Privada, Publica e Dominio)." }
  else { Aviso "Nao consegui criar a regra do Firewall: as estacoes podem nao conectar. Crie a regra de entrada TCP $porta manualmente." }
}

# ---------------------------------------------------------------- 4. atalho + inicio automatico
Passo '4/6 Atalho e inicio automatico'
& (Join-Path $root 'criar-atalho.ps1')
$auto = -not $SemInicioAutomatico -and (Pergunta 'Ligar o servidor sozinho quando o Windows entrar? (recomendado: os conectores do Claude e as estacoes dependem dele)' $true)
if ($auto) { & (Join-Path $root 'inicio-automatico.ps1') } else { Write-Host 'Inicio automatico nao ligado (para ligar depois: inicio-automatico.ps1).' }

# ---------------------------------------------------------------- 5. ligar o servidor
Passo '5/6 Ligar o servidor'
if (Ligado) { Ok "O servidor ja esta ligado em $local." }
else {
  Write-Host 'Ligando o servidor em segundo plano...'
  Start-Process -FilePath $node -ArgumentList '--disable-warning=ExperimentalWarning', "`"$(Join-Path $root 'src\server.ts')`"" -WorkingDirectory $root -WindowStyle Hidden
  $ok = $false; for ($i = 0; $i -lt 30 -and -not $ok; $i++) { Start-Sleep 1; $ok = Ligado }
  if (-not $ok) { Falha "O servidor nao respondeu em $local. Abra o atalho Checkout para ver a mensagem de erro (ou rode iniciar-checkout.bat)." }
  Ok "Servidor ligado em $local."
}

# ---------------------------------------------------------------- 6. impressora neste PC (QZ Tray)
Passo '6/6 Impressora de etiqueta neste PC'
$temImpressora = $ComImpressora -or (-not $SemImpressora -and (Pergunta 'Este PC (o servidor) tambem imprime etiquetas?' $false))
if ($temImpressora) {
  # o configurador da estacao instala o QZ Tray e grava o certificado; depois o atalho volta a ser o do servidor
  & (Join-Path $root 'estacao\configurar-estacao.ps1') -Servidor $local -ComImpressora -SemPausa
  & (Join-Path $root 'criar-atalho.ps1') | Out-Null
  & $node (Join-Path $root 'tools\qz-certificado.mjs') --liberar
} else { Write-Host 'Sem impressora neste PC: pulei o QZ Tray.' }

# ---------------------------------------------------------------- enderecos para as estacoes
$ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
  Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' } | Sort-Object InterfaceAlias
Write-Host ''
Ok 'PRONTO.'
Write-Host "- Neste PC: atalho Checkout na Area de Trabalho (ou $local)."
Write-Host '- Nas estacoes, abra no navegador um destes enderecos (baixa o "Configurar estacao" ja com o servidor certo):'
foreach ($ip in $ips) {
  $rede = if ($ip.IPAddress -match '^25\.') { 'Hamachi' } elseif ($ip.IPAddress -match '^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.') { 'Tailscale' } else { $ip.InterfaceAlias }
  Write-Host ("    {0,-28} http://{1}:{2}/api/estacao/configurar-estacao.cmd" -f "[$rede]", $ip.IPAddress, $porta)
}
Write-Host '  Use o da rede em que a estacao esta (mesma rede local, Hamachi ou Tailscale).'
Write-Host '- Lojas, usuarios e bancadas continuam em Configuracoes, dentro do Checkout.'
Read-Host 'Enter para fechar'
