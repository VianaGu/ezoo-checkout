# Liga o SERVIDOR do Checkout automaticamente quando este usuario entra no Windows (sem abrir a janela do app).
# Necessario quando este sistema e responsavel pelos tokens: os conectores do Claude dependem dele ligado.
#   Instalar:  powershell -ExecutionPolicy Bypass -File inicio-automatico.ps1
#   Remover:   powershell -ExecutionPolicy Bypass -File inicio-automatico.ps1 -Remover
param([switch]$Remover)
$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'Checkout - servidor.lnk'
$oldLnkPath = Join-Path $startup 'eZoo Checkout - servidor.lnk'
if (Test-Path -LiteralPath $oldLnkPath) { Remove-Item -LiteralPath $oldLnkPath -Force }
if ($Remover) { if (Test-Path $lnkPath) { Remove-Item $lnkPath -Force }; Write-Host 'Inicio automatico removido.'; exit 0 }
$root = $PSScriptRoot
# Node que vem junto com o instalador (pasta runtime); sem ele, o Node instalado no Windows
$node = Join-Path $root 'runtime\node.exe'
if (-not (Test-Path $node)) { $node = (Get-Command node -ErrorAction Stop).Source }
$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($lnkPath)
$lnk.TargetPath = $node
$lnk.Arguments = "--disable-warning=ExperimentalWarning `"$root\src\server.ts`""
$lnk.WorkingDirectory = $root
$lnk.WindowStyle = 7
$lnk.IconLocation = (Join-Path $root 'public\icon.ico') + ',0'
$lnk.Description = 'Checkout - servidor (inicio automatico)'
$lnk.Save()
Write-Host "Inicio automatico instalado: $lnkPath"
