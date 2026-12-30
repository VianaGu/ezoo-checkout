# Instala o Checkout neste computador (rodar dentro da pasta descompactada do pacote).
#   powershell -ExecutionPolicy Bypass -File instalar.ps1
#   powershell -ExecutionPolicy Bypass -File instalar.ps1 -Dados "D:\checkout-dados-2026-12-07-1330"            (traz os dados do PC antigo)
#   powershell -ExecutionPolicy Bypass -File instalar.ps1 -Dados "D:\checkout-dados-..." -Substituir          (troca dados ja existentes)
#   powershell -ExecutionPolicy Bypass -File instalar.ps1 -InicioAutomatico                                    (liga o servidor ao entrar no Windows)
param([string]$Dados, [switch]$Substituir, [switch]$InicioAutomatico)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root
Write-Host '== Checkout: instalacao ==' -ForegroundColor Cyan

if ($root -match 'OneDrive|Dropbox|Google Drive|iCloud') {
  Write-Warning "A pasta do programa esta numa pasta sincronizada ($root). Funciona, mas o ideal e algo como C:\Checkout."
}

# 1) Node.js 24
function Get-NodeMajor { try { [int]((node -v) -replace '^v(\d+)\..*$', '$1') } catch { 0 } }
$major = Get-NodeMajor
if ($major -lt 24) {
  Write-Host 'Node.js 24 nao encontrado. Tentando instalar pelo winget...'
  try {
    winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
    $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $major = Get-NodeMajor
  } catch { }
  if ($major -lt 24) { throw 'Instale o Node.js 24 LTS (https://nodejs.org), feche e abra o PowerShell, e rode este instalador de novo.' }
}
Write-Host "Node.js $(node -v) ok"

# 2) Dependencias: o pacote ja traz node_modules (funciona sem internet). Se faltar ou nao carregar, reinstala.
$depsOk = $false
if (Test-Path (Join-Path $root 'node_modules\@treeunfe\nfe')) {
  node -e "import('@treeunfe/nfe').then(()=>process.exit(0),()=>process.exit(1))"
  $depsOk = ($LASTEXITCODE -eq 0)
}
if (-not $depsOk) {
  Write-Host 'Instalando dependencias (precisa de internet)...'
  npm ci
  if ($LASTEXITCODE -ne 0) { throw 'npm ci falhou.' }
}
Write-Host 'Dependencias ok'

# 3) Dados do PC antigo (opcional)
if ($Dados) {
  $args2 = @('tools/dados.mjs', 'importar', $Dados)
  if ($Substituir) { $args2 += '--substituir' }
  node @args2
  if ($LASTEXITCODE -ne 0) { throw 'Importacao dos dados nao concluida (veja a mensagem acima).' }
}

# 4) Atalho na Area de Trabalho e inicio automatico
& (Join-Path $root 'criar-atalho.ps1')
if ($InicioAutomatico) { & (Join-Path $root 'inicio-automatico.ps1') }

Write-Host ''
Write-Host 'Pronto. Abra pelo atalho "Checkout" na Area de Trabalho (ou rode iniciar-checkout.bat).' -ForegroundColor Green
if (-not $Dados) { Write-Host 'Sem dados importados: o sistema comeca vazio, com os logins padrao. Troque as senhas em Configuracoes > Usuarios.' }
