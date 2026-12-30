# Desinstala o Checkout (chamado por "Aplicativos instalados" do Windows).
# Os dados (pedidos, usuarios, tokens, certificado) ficam, a nao ser que voce escolha apagar.
Add-Type -AssemblyName System.Windows.Forms
$dir = $PSScriptRoot
$titulo = 'Desinstalar o Checkout'
$r = [System.Windows.Forms.MessageBox]::Show('Remover o programa Checkout deste PC?', $titulo, 'YesNo', 'Question')
if ($r -ne 'Yes') { exit 0 }
$dados = Join-Path $env:LOCALAPPDATA 'ezoo-checkout'
$apagarDados = [System.Windows.Forms.MessageBox]::Show("Apagar tambem os DADOS?`n`nPedidos, usuarios, tokens das lojas e certificado A1 em:`n$dados`n`nNao = manter os dados (recomendado; uma nova instalacao usa de novo).", $titulo, 'YesNo', 'Warning', 'Button2')

# Fecha o servidor que roda a partir desta pasta
Get-Process node -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -like "$dir\*" } catch { $false } } | ForEach-Object { try { $_.Kill(); $_.WaitForExit(5000) } catch { } }

$atalhos = @(
  (Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Checkout.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Checkout.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Programs')) 'Checkout - Configurar servidor.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Startup')) 'Checkout - servidor.lnk')
)
foreach ($a in $atalhos) { if (Test-Path -LiteralPath $a) { Remove-Item -LiteralPath $a -Force } }
Remove-Item -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Checkout' -Recurse -Force -ErrorAction SilentlyContinue

if ($apagarDados -eq 'Yes' -and (Test-Path -LiteralPath $dados)) { Remove-Item -LiteralPath $dados -Recurse -Force -ErrorAction SilentlyContinue }

# A pasta do programa e apagada logo depois que este script termina (ele esta dentro dela)
Start-Process cmd.exe -ArgumentList '/c', "timeout /t 2 /nobreak >nul & rmdir /s /q `"$dir`"" -WindowStyle Hidden
[System.Windows.Forms.MessageBox]::Show('O Checkout foi removido.' + $(if ($apagarDados -ne 'Yes') { "`n`nOs dados continuam em $dados." } else { '' }), $titulo, 'OK', 'Information') | Out-Null
