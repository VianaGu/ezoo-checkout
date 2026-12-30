# Copia os DADOS do Checkout (pedidos, usuarios, lojas liberadas, chaves dos apps, certificado A1 e senha, NF-e)
# para levar a outro PC. O conteudo e SENSIVEL: salve num pendrive, nao em pasta de nuvem nem e-mail.
#   powershell -ExecutionPolicy Bypass -File exportar-dados.ps1 -Destino E:\              (SEM tokens: reconecte as contas no PC novo)
#   powershell -ExecutionPolicy Bypass -File exportar-dados.ps1 -Destino E:\ -ComTokens   (COM os tokens do Mercado Livre, Shopee e UpSeller)
param([Parameter(Mandatory = $true)][string]$Destino, [switch]$ComTokens)
$ErrorActionPreference = 'Stop'
if ($Destino -match 'OneDrive|Dropbox|Google Drive|iCloud') {
  throw "Destino em pasta de nuvem ($Destino). Os dados tem chaves e o certificado A1: use um pendrive ou pasta local."
}
New-Item -ItemType Directory -Force $Destino | Out-Null
$extra = @()
if ($ComTokens) { $extra += '--com-tokens' }
node (Join-Path $PSScriptRoot 'tools\dados.mjs') exportar $Destino @extra
if ($LASTEXITCODE -ne 0) { throw 'Exportacao falhou.' }
if ($ComTokens) {
  Write-Host ''
  Write-Host 'IMPORTANTE: depois de instalar no PC novo, DESLIGUE o servidor deste PC e tire o inicio automatico' -ForegroundColor Yellow
  Write-Host '(inicio-automatico.ps1 -Remover). Os dois ligados ao mesmo tempo renovam os mesmos tokens e um derruba o outro.' -ForegroundColor Yellow
}
