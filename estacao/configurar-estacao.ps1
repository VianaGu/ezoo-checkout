# Configura um PC como ESTACAO do Checkout (o PC que so abre a tela; o banco fica no servidor).
# Faz tudo de uma vez:
#   1. confere se o servidor responde e pergunta por qual rede usar: rede local, Tailscale ou Hamachi
#      (testa cada uma a partir deste PC e mostra o tempo de resposta)
#   2. (uma permissao de administrador) cria o "atalho de rede" localhost -> servidor e, se tiver impressora,
#      instala o QZ Tray e faz ele confiar no Checkout
#   3. cria o atalho "Checkout" na Area de Trabalho, abrindo por http://localhost:PORTA
#   4. (se tiver impressora) reinicia o QZ Tray e confere se ele responde
# Por que localhost: o Chrome/Edge bloqueiam uma pagina aberta por IP "de fora" (ex.: Hamachi 25.x) de falar com o
# QZ Tray, que roda em localhost neste PC ("bloqueado pela privacidade" / acesso a rede local). Abrindo o Checkout por
# localhost, a pagina e o QZ ficam no mesmo endereco e o navegador nao bloqueia. O repasse e feito pelo proprio Windows
# (netsh interface portproxy + servico Auxiliar IP), fica gravado e volta sozinho depois de reiniciar.
# Para trocar de rede (ex.: Hamachi -> Tailscale), basta rodar de novo e escolher a outra.
# Uso: dois cliques em "Configurar estacao.cmd", ou
#   powershell -ExecutionPolicy Bypass -File configurar-estacao.ps1 [-Servidor http://192.168.1.101:3000] [-SemImpressora] [-SemLocalhost]
# -Rede Tailscale|Hamachi|Local: escolhe a rede sem perguntar
# -SemPausa: nao espera Enter no fim (usado pelo configurar-servidor.ps1 quando o servidor tambem imprime)
param([string]$Servidor, [switch]$SemImpressora, [switch]$ComImpressora, [switch]$SemLocalhost, [switch]$SemPausa, [ValidateSet('', 'Tailscale', 'Hamachi', 'Local')][string]$Rede = '')
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
function Passo($t) { Write-Host ''; Write-Host "== $t" -ForegroundColor Cyan }
function Falha($t) { Write-Host ''; Write-Host "[ERRO] $t" -ForegroundColor Red; Read-Host 'Enter para fechar'; exit 1 }

# ---- escolha da rede (Tailscale, Hamachi ou rede local)
function TipoRede($ip) {
  if ($ip -match '^25\.') { return 'Hamachi' }
  if ($ip -match '^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.') { return 'Tailscale' }
  return 'Local'
}
# Testa um endereco a partir DESTE PC: milissegundos, ou $null se nao responder (ou se for outro computador)
function MedirServidor($url) {
  try {
    $r = Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 5
    if (-not $r.ok -or @($r.lanUrls) -notcontains $url) { return $null }
    $t = [Diagnostics.Stopwatch]::StartNew()
    foreach ($n in 1..3) { Invoke-RestMethod -Uri "$url/api/health" -TimeoutSec 5 | Out-Null }
    return [int][Math]::Max(1, $t.ElapsedMilliseconds / 3)
  } catch { return $null }
}
# Mostra as redes do servidor e devolve o endereco escolhido. $Atual = endereco que ja respondeu.
function EscolherRede($Urls, $Atual, $Preferida) {
  $nomes = @{ Local = 'Rede local (mesmo Wi-Fi/cabo do servidor)'; Tailscale = 'Tailscale'; Hamachi = 'Hamachi' }
  $ordem = @{ Local = 0; Tailscale = 1; Hamachi = 2 }
  # so aceita http://IPv4:porta (o endereco entra num comando de administrador)
  $lista = @(@($Urls) + @($Atual) | Where-Object { $_ -match '^http://\d{1,3}(\.\d{1,3}){3}:\d{1,5}$' } | Select-Object -Unique |
    ForEach-Object { [pscustomobject]@{ Url = $_; Tipo = (TipoRede ([Uri]$_).Host); Ms = $null } } | Sort-Object { $ordem[$_.Tipo] }, Url)
  if (-not $lista.Count) { return $Atual }
  while ($true) {
    Write-Host 'Testando as redes a partir deste PC...'
    foreach ($o in $lista) { $o.Ms = MedirServidor $o.Url }
    if ($Preferida) {
      $o = $lista | Where-Object { $_.Tipo -eq $Preferida -and $_.Ms } | Select-Object -First 1
      if (-not $o) { Falha "O servidor nao respondeu pela rede $Preferida. Confira se ela esta ligada neste PC e no servidor." }
      return $o.Url
    }
    Write-Host ''
    Write-Host 'Por qual rede este PC vai usar o Checkout?' -ForegroundColor Cyan
    $padrao = 0
    for ($i = 0; $i -lt $lista.Count; $i++) {
      $o = $lista[$i]
      if ($o.Ms) { if (-not $padrao) { $padrao = $i + 1 }; $estado = "funcionando ($($o.Ms) ms)"; $cor = 'Green' }
      else {
        $estado = 'nao responde neste PC'; $cor = 'DarkGray'
        $servico = @{ Tailscale = 'Tailscale'; Hamachi = 'Hamachi2Svc' }[$o.Tipo]
        if ($servico) {
          $sv = Get-Service $servico -ErrorAction SilentlyContinue
          if (-not $sv) { $estado = "nao instalado neste PC" } elseif ($sv.Status -ne 'Running') { $estado = "desligado neste PC" }
        }
      }
      Write-Host ("  {0} - {1,-42} {2,-28} {3}" -f ($i + 1), $nomes[$o.Tipo], $o.Url, $estado) -ForegroundColor $cor
    }
    Write-Host '  T - Testar de novo (depois de ligar o Tailscale ou o Hamachi)'
    $dica = if ($padrao) { "Digite o numero e Enter (so Enter = $padrao)" } else { 'Nenhuma rede respondeu. Ligue uma delas e digite T' }
    while ($true) {
      $r = "$(Read-Host $dica)".Trim()
      if (-not $r -and $padrao) { $r = "$padrao" }
      if ($r -match '^[tT]$') { break }
      if ($r -match '^\d{1,2}$' -and [int]$r -ge 1 -and [int]$r -le $lista.Count) {
        $o = $lista[[int]$r - 1]
        if ($o.Ms) { return $o.Url }
        Write-Host "Essa rede nao esta funcionando neste PC. Ligue-a e digite T, ou escolha outra." -ForegroundColor Yellow
      } else { Write-Host 'Opcao invalida.' -ForegroundColor Yellow }
    }
  }
}

Write-Host 'CONFIGURAR ESTACAO DO CHECKOUT' -ForegroundColor Green

# ---------------------------------------------------------------- 1. servidor
Passo '1/4 Servidor e rede'
if (-not $Servidor) {
  Write-Host 'Endereco do servidor (aparece no Checkout do servidor em Configuracoes).'
  $Servidor = Read-Host 'Ex.: http://192.168.1.101:3000'
}
$Servidor = $Servidor.Trim().TrimEnd('/')
if ($Servidor -notmatch '^https?://') { $Servidor = "http://$Servidor" }
if ($Servidor -notmatch ':\d+$') { $Servidor = "$Servidor`:3000" }
try { $h = Invoke-RestMethod -Uri "$Servidor/api/health" -TimeoutSec 8 }
catch { Falha "Nao consegui falar com $Servidor. Confira se o servidor esta ligado, se este PC esta na mesma rede (Hamachi/Tailscale verde) e o endereco." }
Write-Host "Servidor respondeu (versao $($h.version))." -ForegroundColor Green
# No proprio servidor (localhost) nao ha rede para escolher
if (([Uri]$Servidor).Host -notmatch '^(localhost|127\.|\[?::1\]?$)' -and ([Uri]$Servidor).Scheme -eq 'http') {
  $Servidor = EscolherRede $h.lanUrls $Servidor $Rede
  Write-Host "Rede escolhida: $(TipoRede ([Uri]$Servidor).Host) ($Servidor)." -ForegroundColor Green
}

$u = [Uri]$Servidor
$hostServidor = $u.Host; $porta = $u.Port
$servidorEhEstePc = $hostServidor -match '^(localhost|127\.|\[?::1\]?$)'
$usarLocalhost = -not $SemLocalhost -and -not $servidorEhEstePc -and $u.Scheme -eq 'http'
if ($usarLocalhost) {
  # A porta local precisa estar livre (ou ja ser o nosso repasse, que roda dentro do svchost do Auxiliar IP)
  $ocupada = Get-NetTCPConnection -LocalPort $porta -State Listen -ErrorAction SilentlyContinue |
    Where-Object { (Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName -ne 'svchost' }
  if ($ocupada) {
    Write-Host "A porta $porta deste PC ja esta em uso por outro programa: o Checkout vai abrir direto por $Servidor." -ForegroundColor Yellow
    Write-Host 'Nesse caso o navegador pode bloquear o QZ Tray. Feche o programa que usa a porta e rode de novo.' -ForegroundColor Yellow
    $usarLocalhost = $false
  }
}
$enderecoTela = if ($usarLocalhost) { "http://localhost:$porta" } else { $Servidor }

$temImpressora = $ComImpressora -or (-not $SemImpressora -and ((Read-Host 'Este PC tem impressora de etiqueta? (S/N)') -match '^[sS]'))

# ---------------------------------------------------------------- 2. permissao de administrador (repasse + QZ)
Passo '2/4 Repasse localhost e QZ Tray (permissao de administrador)'
$qzDir = 'C:\Program Files\QZ Tray'
$tmp = Join-Path $env:TEMP ('checkout-estacao-' + [guid]::NewGuid().ToString('N')); New-Item -ItemType Directory $tmp | Out-Null
$admLinhas = @('$ErrorActionPreference = ''Continue''')
if ($usarLocalhost) {
  $admLinhas += "netsh interface portproxy delete v4tov4 listenaddress=127.0.0.1 listenport=$porta | Out-Null"
  $admLinhas += "netsh interface portproxy add v4tov4 listenaddress=127.0.0.1 listenport=$porta connectaddress=$hostServidor connectport=$porta | Out-Null"
  $admLinhas += 'Set-Service iphlpsvc -StartupType Automatic'
  $admLinhas += 'Start-Service iphlpsvc'
  $admLinhas += 'Restart-Service iphlpsvc -Force'
}

$cert = $null; $instalador = $null
if ($temImpressora) {
  # certificado do Checkout (publico) vindo do servidor
  $cert = Join-Path $tmp 'override.crt'
  try { Invoke-WebRequest -UseBasicParsing "$Servidor/api/qz/certificate" -OutFile $cert } catch { Falha 'O servidor nao tem certificado do QZ. No SERVIDOR rode: node tools/qz-certificado.mjs --liberar' }
  if (-not ((Get-Content $cert -Raw) -match 'BEGIN CERTIFICATE')) { Falha 'O servidor devolveu um certificado invalido.' }

  if (-not (Test-Path "$qzDir\qz-tray.exe")) {
    Write-Host 'Baixando o QZ Tray do site oficial (GitHub qzind/tray, ~140 MB)...'
    $rel = Invoke-RestMethod 'https://api.github.com/repos/qzind/tray/releases/latest' -Headers @{ 'User-Agent' = 'checkout-estacao' }
    $asset = $rel.assets | Where-Object { $_.name -match 'x86_64\.exe$' } | Select-Object -First 1
    if (-not $asset) { Falha 'Nao achei o instalador do QZ Tray. Baixe manualmente em qz.io/download e rode este script de novo.' }
    $instalador = Join-Path $tmp 'qz-tray.exe'
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest -UseBasicParsing $asset.browser_download_url -OutFile $instalador
    $sig = Get-AuthenticodeSignature $instalador
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'QZ Industries') { Remove-Item $instalador -Force; Falha 'A assinatura do instalador do QZ Tray nao confere. Nada foi instalado.' }
    Write-Host "QZ Tray $($rel.tag_name) baixado, assinatura da QZ Industries conferida." -ForegroundColor Green
  } else { Write-Host 'QZ Tray ja instalado.' }

  if ($instalador) { $admLinhas += "Start-Process -FilePath '$instalador' -ArgumentList '/S' -Wait" }
  $admLinhas += "for (`$i = 0; `$i -lt 60 -and -not (Test-Path '$qzDir\qz-tray.exe'); `$i++) { Start-Sleep 2 }"
  $admLinhas += "Copy-Item -LiteralPath '$cert' -Destination '$qzDir\override.crt' -Force"
}

if ($admLinhas.Count -gt 1) {
  Write-Host 'O Windows vai pedir permissao de administrador: clique em Sim.' -ForegroundColor Yellow
  $adm = Join-Path $tmp 'admin.ps1'
  $admLinhas -join "`r`n" | Set-Content -LiteralPath $adm -Encoding ASCII
  try { $p = Start-Process powershell.exe -ArgumentList '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$adm`"" -Verb RunAs -PassThru -WindowStyle Hidden; $p.WaitForExit() }
  catch { Falha 'Permissao de administrador recusada. Rode de novo e clique em Sim.' }
}

if ($usarLocalhost) {
  $okLocal = $false
  for ($i = 0; $i -lt 10 -and -not $okLocal; $i++) {
    try { Invoke-RestMethod -Uri "$enderecoTela/api/health" -TimeoutSec 5 | Out-Null; $okLocal = $true } catch { Start-Sleep 1 }
  }
  if ($okLocal) { Write-Host "Repasse criado: $enderecoTela -> $Servidor (volta sozinho ao reiniciar)." -ForegroundColor Green }
  else {
    Write-Host "O repasse localhost nao respondeu: o atalho vai abrir direto por $Servidor (o QZ pode ser bloqueado pelo navegador)." -ForegroundColor Yellow
    $enderecoTela = $Servidor
  }
}
if ($temImpressora -and -not (Test-Path "$qzDir\override.crt")) { Falha 'Nao consegui gravar o certificado na pasta do QZ Tray.' }

# ---------------------------------------------------------------- 3. atalho
Passo '3/4 Atalho na Area de Trabalho'
$nav = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
         "$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $nav) { Falha 'Edge ou Chrome nao encontrado neste PC.' }
$dir = Join-Path $env:LOCALAPPDATA 'ezoo-checkout'; New-Item -ItemType Directory -Force $dir | Out-Null
$ico = Join-Path $dir 'icon.ico'
try { Invoke-WebRequest -UseBasicParsing "$Servidor/icon.ico" -OutFile $ico } catch { }
$desk = [Environment]::GetFolderPath('Desktop')
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut((Join-Path $desk 'Checkout.lnk'))
$lnk.TargetPath = $nav
$lnk.Arguments = "--app=$enderecoTela/pedidos --user-data-dir=`"$(Join-Path $dir 'janela-app')`" --kiosk-printing --window-size=1400,900 --autoplay-policy=no-user-gesture-required --no-first-run"
if (Test-Path $ico) { $lnk.IconLocation = "$ico,0" }
$lnk.Description = 'Checkout - conferencia e etiquetas'
$lnk.Save()
Write-Host "Atalho 'Checkout' criado (abre $enderecoTela)." -ForegroundColor Green

# ---------------------------------------------------------------- 4. QZ Tray
Passo '4/4 Impressora termica (QZ Tray)'
if (-not $temImpressora) {
  Write-Host 'Sem impressora: pulei o QZ Tray.'
} else {
  # Reinicia o QZ Tray para carregar o certificado
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'qz-tray\.jar' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep 2
  Start-Process "$qzDir\qz-tray.exe"
  $ok = $false; for ($i = 0; $i -lt 40 -and -not $ok; $i++) { Start-Sleep 2; $ok = [bool](Get-NetTCPConnection -LocalPort 8181, 8182 -State Listen -ErrorAction SilentlyContinue) }
  if ($ok) { Write-Host 'QZ Tray instalado, confiando no Checkout e ligado.' -ForegroundColor Green }
  else { Write-Host 'QZ Tray instalado, mas ainda nao respondeu. Abra o QZ Tray pelo menu Iniciar.' -ForegroundColor Yellow }
}
Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue

Write-Host ''
Write-Host 'PRONTO.' -ForegroundColor Green
Write-Host "- Abra o atalho Checkout na Area de Trabalho (ou $enderecoTela no navegador) e entre escolhendo a estacao deste PC."
if ($temImpressora) { Write-Host '- Em Configuracoes > Buscar impressoras, escolha a impressora de etiqueta. Deixe o QZ Tray aberto.' }
if ($usarLocalhost) { Write-Host "- Para trocar de rede (Tailscale, Hamachi ou rede local), rode este configurador de novo e escolha a outra." }
if (-not $SemPausa) { Read-Host 'Enter para fechar' }
