# Gera o pacote do PROGRAMA para instalar em outro PC (sem dados, sem senhas, sem tokens).
#   powershell -ExecutionPolicy Bypass -File empacotar.ps1                 -> dist\Checkout-programa-AAAA-MM-DD.zip
#   powershell -ExecutionPolicy Bypass -File empacotar.ps1 -SemDependencias -> zip menor; o outro PC baixa as dependencias (npm ci)
# Os DADOS (pedidos, usuarios, tokens, certificado) saem separados: powershell -ExecutionPolicy Bypass -File exportar-dados.ps1
param([switch]$SemDependencias)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dist = Join-Path $root 'dist'
$stage = Join-Path $env:TEMP ("checkout-pacote-" + [guid]::NewGuid().ToString('N'))
$pasta = Join-Path $stage 'Checkout'
New-Item -ItemType Directory -Force $pasta, $dist | Out-Null

# Nunca entram: dados, .env (segredos), capturas HAR, pacotes anteriores
$fora = @('dist', 'data', '.env', 'estacao-servidor.txt')
if ($SemDependencias) { $fora += 'node_modules' }
Get-ChildItem -LiteralPath $root -Force | Where-Object { $fora -notcontains $_.Name -and $_.Name -notlike '.env.*' -or $_.Name -eq '.env.example' } | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $pasta -Recurse -Force
}
$proibidos = @('.har', '.db', '.db-wal', '.db-shm', '.pfx', '.p12')
Get-ChildItem -LiteralPath $pasta -Recurse -Force -File | Where-Object { $proibidos -contains $_.Extension.ToLower() } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }

$nome = 'Checkout-programa-' + (Get-Date -Format 'yyyy-MM-dd') + ($(if ($SemDependencias) { '-sem-dependencias' } else { '' })) + '.zip'
$zip = Join-Path $dist $nome
if (Test-Path $zip) { Remove-Item $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($pasta, $zip, [System.IO.Compression.CompressionLevel]::Optimal, $true)
Remove-Item -LiteralPath $stage -Recurse -Force
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host "Pacote do programa: $zip ($mb MB)" -ForegroundColor Green
