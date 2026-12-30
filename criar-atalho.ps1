# Cria o atalho "Checkout" na Area de Trabalho.
#   Computador SERVIDOR (o que guarda o banco):   powershell -ExecutionPolicy Bypass -File criar-atalho.ps1
#   Computador ESTACAO (so abre a janela):         powershell -ExecutionPolicy Bypass -File criar-atalho.ps1 -Estacao http://192.168.0.10:3000
param([string]$Estacao)
$ErrorActionPreference = 'Stop'
$desk = [Environment]::GetFolderPath('Desktop')
$oldLink = Join-Path $desk 'eZoo Checkout.lnk'
if (Test-Path -LiteralPath $oldLink) { Remove-Item -LiteralPath $oldLink -Force }
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut((Join-Path $desk 'Checkout.lnk'))
if ($Estacao) {
  $Estacao = $Estacao.TrimEnd('/')
  $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
            "$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $edge) { throw 'Edge/Chrome nao encontrado.' }
  $dir = Join-Path $env:LOCALAPPDATA 'ezoo-checkout'; New-Item -ItemType Directory -Force $dir | Out-Null
  $ico = Join-Path $dir 'icon.ico'
  try { Invoke-WebRequest -UseBasicParsing "$Estacao/icon.ico" -OutFile $ico } catch { Write-Warning "Nao baixei o icone ($Estacao fora do ar?). O atalho funciona mesmo assim." }
  $lnk.TargetPath = $edge
  $perfil = Join-Path $dir 'janela-app'
  $lnk.Arguments = "--app=$Estacao/pedidos --user-data-dir=`"$perfil`" --kiosk-printing --window-size=1400,900 --autoplay-policy=no-user-gesture-required --no-first-run"
  if (Test-Path $ico) { $lnk.IconLocation = "$ico,0" }
  Write-Host "Atalho de ESTACAO criado apontando para $Estacao"
} else {
  $root = $PSScriptRoot
  $lnk.TargetPath = Join-Path $root 'iniciar-checkout.bat'
  $lnk.WorkingDirectory = $root
  $lnk.WindowStyle = 7
  $lnk.IconLocation = (Join-Path $root 'public\icon.ico') + ',0'
  Write-Host 'Atalho de SERVIDOR criado (liga o servidor e abre a janela).'
}
$lnk.Description = 'Checkout - conferencia e etiquetas'
$lnk.Save()
