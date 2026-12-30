# Instalador do Checkout (janela). Aberto pelo "Instalar Checkout.cmd" que fica ao lado do payload.zip.
# Feito em PowerShell (assinado pela Microsoft) porque o Controle Inteligente de Aplicativos do Windows 11 bloqueia .exe sem assinatura.
# Teste sem janela, sem atalhos e sem registro:  setup.ps1 -Teste -Pasta C:\algum\lugar
param([switch]$Teste, [string]$Pasta)
$ErrorActionPreference = 'Stop'
$aqui = $PSScriptRoot
$payload = Join-Path $aqui 'payload.zip'
$padrao = Join-Path $env:LOCALAPPDATA 'Programs\Checkout'
$dadosDir = Join-Path $env:LOCALAPPDATA 'ezoo-checkout\data'
function Tem-Dados { (Test-Path $dadosDir) -and @(Get-ChildItem $dadosDir -Filter *.db -ErrorAction SilentlyContinue).Count -gt 0 }
function Rodando-Em($dir) {
  $full = ([IO.Path]::GetFullPath($dir)).TrimEnd('\') + '\'
  @(Get-Process node -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -and $_.Path.StartsWith($full, [StringComparison]::OrdinalIgnoreCase) } catch { $false } })
}
function Atalho($caminho, $alvo, $argumentos, $pasta, $icone, $descricao) {
  $sh = New-Object -ComObject WScript.Shell
  $l = $sh.CreateShortcut($caminho)
  $l.TargetPath = $alvo; $l.Arguments = $argumentos; $l.WorkingDirectory = $pasta; $l.WindowStyle = 7; $l.Description = $descricao
  if (Test-Path $icone) { $l.IconLocation = "$icone,0" }
  $l.Save()
}

function Instalar($o, [scriptblock]$progresso) {
  $dir = [IO.Path]::GetFullPath($o.Pasta)
  New-Item -ItemType Directory -Force $dir | Out-Null
  & $progresso 2 'Fechando o Checkout, se estiver aberto...'
  foreach ($p in (Rodando-Em $dir)) { try { $p.Kill(); $p.WaitForExit(5000) | Out-Null } catch { } }

  # Atualização: troca o programa, nunca os dados (ficam em %LOCALAPPDATA%\ezoo-checkout\data)
  & $progresso 4 'Removendo a versão anterior do programa...'
  foreach ($sub in 'src', 'public', 'tools', 'node_modules', 'runtime', 'test', 'docs') {
    $p = Join-Path $dir $sub; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }
  }

  Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
  $zip = [IO.Compression.ZipFile]::OpenRead($payload)
  try {
    $total = $zip.Entries.Count; $n = 0
    foreach ($e in $zip.Entries) {
      $n++
      $alvo = [IO.Path]::GetFullPath((Join-Path $dir $e.FullName))
      if (-not $alvo.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { continue }
      if ($e.FullName.EndsWith('/') -or $e.FullName.EndsWith('\')) { New-Item -ItemType Directory -Force $alvo | Out-Null; continue }
      $pai = [IO.Path]::GetDirectoryName($alvo); if (-not (Test-Path -LiteralPath $pai)) { New-Item -ItemType Directory -Force $pai | Out-Null }
      [IO.Compression.ZipFileExtensions]::ExtractToFile($e, $alvo, $true)
      if ($n % 250 -eq 0 -or $n -eq $total) { & $progresso (5 + [int](80 * $n / $total)) "Copiando arquivos... $n de $total" }
    }
  } finally { $zip.Dispose() }
  $node = Join-Path $dir 'runtime\node.exe'
  if (-not (Test-Path $node)) { throw 'O pacote não trouxe o Node.js (runtime\node.exe).' }

  if ($o.Dados) {
    & $progresso 88 'Trazendo os dados do outro PC...'
    $a = @((Join-Path $dir 'tools\dados.mjs'), 'importar', $o.Dados.TrimEnd('\'))
    if ($o.Substituir) { $a += '--substituir' }
    $saida = & $node @a 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Não consegui trazer os dados:`n$($saida.Trim())" }
  }
  if ($o.Teste) { & $progresso 100 'Pronto.'; return }

  & $progresso 92 'Criando atalhos...'
  $icone = Join-Path $dir 'public\icon.ico'
  $argsApp = '--disable-warning=ExperimentalWarning "' + (Join-Path $dir 'src\launcher.ts') + '" --servidor'
  $desk = [Environment]::GetFolderPath('DesktopDirectory'); $menu = [Environment]::GetFolderPath('Programs'); $ini = [Environment]::GetFolderPath('Startup')
  foreach ($velho in (Join-Path $desk 'eZoo Checkout.lnk'), (Join-Path $ini 'eZoo Checkout - servidor.lnk')) { if (Test-Path -LiteralPath $velho) { Remove-Item -LiteralPath $velho -Force } }
  if ($o.AreaDeTrabalho) { Atalho (Join-Path $desk 'Checkout.lnk') $node $argsApp $dir $icone 'Abrir o Checkout' }
  elseif (Test-Path (Join-Path $desk 'Checkout.lnk')) { Remove-Item (Join-Path $desk 'Checkout.lnk') -Force }
  Atalho (Join-Path $menu 'Checkout.lnk') $node $argsApp $dir $icone 'Abrir o Checkout'
  # Menu Iniciar > "Checkout - Configurar servidor" (firewall, certificado do QZ, enderecos das estacoes); janela normal, e interativo
  $cfg = Join-Path $dir 'Configurar servidor.cmd'
  if (Test-Path -LiteralPath $cfg) { Atalho (Join-Path $menu 'Checkout - Configurar servidor.lnk') $cfg '' $dir $icone 'Configurar este PC como servidor do Checkout'; $l = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $menu 'Checkout - Configurar servidor.lnk')); $l.WindowStyle = 1; $l.Save() }
  $auto = Join-Path $ini 'Checkout - servidor.lnk'
  if ($o.InicioAutomatico) { Atalho $auto $node ('--disable-warning=ExperimentalWarning "' + (Join-Path $dir 'src\server.ts') + '"') $dir $icone 'Checkout - servidor (início automático)' }
  elseif (Test-Path -LiteralPath $auto) { Remove-Item -LiteralPath $auto -Force }

  & $progresso 96 'Registrando no Windows...'
  $k = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Checkout'
  New-Item -Path $k -Force | Out-Null
  $versao = try { (Get-Content (Join-Path $dir 'package.json') -Raw | ConvertFrom-Json).version } catch { '1.0' }
  $tamanho = [int]((Get-ChildItem $dir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum / 1KB)
  Set-ItemProperty $k -Name DisplayName -Value 'Checkout'
  Set-ItemProperty $k -Name DisplayVersion -Value $versao
  Set-ItemProperty $k -Name Publisher -Value 'Checkout'
  Set-ItemProperty $k -Name InstallLocation -Value $dir
  Set-ItemProperty $k -Name DisplayIcon -Value $icone
  Set-ItemProperty $k -Name UninstallString -Value ('powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + (Join-Path $dir 'desinstalar.ps1') + '"')
  New-ItemProperty $k -Name NoModify -Value 1 -PropertyType DWord -Force | Out-Null
  New-ItemProperty $k -Name NoRepair -Value 1 -PropertyType DWord -Force | Out-Null
  New-ItemProperty $k -Name EstimatedSize -Value $tamanho -PropertyType DWord -Force | Out-Null

  if ($o.Abrir) { & $progresso 98 'Abrindo o Checkout...'; Start-Process $node -ArgumentList $argsApp -WorkingDirectory $dir -WindowStyle Minimized }
  & $progresso 100 'Pronto.'
}

if (-not (Test-Path $payload)) { throw "payload.zip não encontrado ao lado do instalador ($aqui). Descompacte o pacote inteiro antes de instalar." }

if ($Teste) {
  Instalar @{ Pasta = $(if ($Pasta) { $Pasta } else { $padrao }); Teste = $true } { param($p, $m) Write-Host "[$p%] $m" }
  exit 0
}

# ------------------------------------------------------------------ janela
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()
$verde = [Drawing.Color]::FromArgb(0x12, 0x39, 0x2b)
$f = New-Object Windows.Forms.Form
$f.Text = 'Instalar o Checkout'; $f.FormBorderStyle = 'FixedDialog'; $f.MaximizeBox = $false; $f.StartPosition = 'CenterScreen'
$f.ClientSize = New-Object Drawing.Size(560, 430); $f.Font = New-Object Drawing.Font('Segoe UI', 9.5); $f.BackColor = [Drawing.Color]::White
$ico = Join-Path $aqui 'icon.ico'; if (Test-Path $ico) { $f.Icon = New-Object Drawing.Icon($ico) }

$topo = New-Object Windows.Forms.Panel; $topo.BackColor = $verde; $topo.SetBounds(0, 0, 560, 78); $f.Controls.Add($topo)
$t1 = New-Object Windows.Forms.Label; $t1.Text = 'Checkout'; $t1.ForeColor = 'White'; $t1.Font = New-Object Drawing.Font('Segoe UI', 18, [Drawing.FontStyle]::Bold); $t1.SetBounds(22, 10, 400, 36); $topo.Controls.Add($t1)
$t2 = New-Object Windows.Forms.Label; $t2.Text = 'Conferência, etiquetas e notas dos pedidos. Tudo o que precisa já vem neste instalador.'; $t2.ForeColor = [Drawing.Color]::FromArgb(0xe4, 0xef, 0xe9); $t2.SetBounds(24, 48, 520, 22); $topo.Controls.Add($t2)

function Novo($tipo, $texto, $x, $y, $w, $h) { $c = New-Object "Windows.Forms.$tipo"; if ($texto) { $c.Text = $texto }; $c.SetBounds($x, $y, $w, $h); $f.Controls.Add($c); $c }
function Escolher($caixa) { $d = New-Object Windows.Forms.FolderBrowserDialog; if (Test-Path $caixa.Text) { $d.SelectedPath = $caixa.Text }; if ($d.ShowDialog($f) -eq 'OK') { $caixa.Text = $d.SelectedPath } }

$y = 96
$l = Novo Label 'Pasta do programa' 22 $y 300 20; $l.Font = New-Object Drawing.Font('Segoe UI', 9.5, [Drawing.FontStyle]::Bold); $y += 22
$pasta = Novo TextBox $padrao 22 $y 420 26
$bPasta = Novo Button 'Alterar...' 450 ($y - 1) 88 28; $bPasta.Add_Click({ Escolher $pasta }); $y += 42
$cDesk = Novo CheckBox 'Criar atalho na Área de Trabalho' 22 $y 516 24; $cDesk.Checked = $true; $y += 30
$cAuto = Novo CheckBox 'Ligar o servidor quando o Windows iniciar (use no PC que fica ligado no galpão)' 22 $y 516 24; $y += 30
$cDados = Novo CheckBox 'Trazer os dados de outro PC (pasta checkout-dados-... do pendrive)' 22 $y 516 24; $y += 28
$dados = Novo TextBox '' 42 $y 400 26; $dados.Enabled = $false
$bDados = Novo Button 'Escolher...' 450 ($y - 1) 88 28; $bDados.Enabled = $false; $bDados.Add_Click({ Escolher $dados })
$cDados.Add_CheckedChanged({ $dados.Enabled = $bDados.Enabled = $cDados.Checked; if ($cDados.Checked -and -not $dados.Text) { Escolher $dados } }); $y += 40
$cAbrir = Novo CheckBox 'Abrir o Checkout ao terminar' 22 $y 516 24; $cAbrir.Checked = $true; $y += 40
$barra = Novo ProgressBar $null 22 $y 516 16; $y += 22
$status = Novo Label $(if (Tem-Dados) { 'Este PC já tem dados do Checkout. Eles serão mantidos (instalar de novo só atualiza o programa).' } else { '' }) 22 $y 516 40; $status.ForeColor = 'DimGray'
$bCancel = Novo Button 'Cancelar' 340 384 96 32; $bCancel.Add_Click({ $f.Close() })
$bInst = Novo Button 'Instalar' 442 384 96 32; $bInst.BackColor = $verde; $bInst.ForeColor = 'White'; $bInst.FlatStyle = 'Flat'; $bInst.Font = New-Object Drawing.Font('Segoe UI', 10, [Drawing.FontStyle]::Bold)
$f.AcceptButton = $bInst; $f.CancelButton = $bCancel
$titulo = $f.Text

$bInst.Add_Click({
  $o = @{ Pasta = $pasta.Text.Trim(); AreaDeTrabalho = $cDesk.Checked; InicioAutomatico = $cAuto.Checked; Abrir = $cAbrir.Checked; Dados = $null; Substituir = $false }
  if (-not $o.Pasta) { [Windows.Forms.MessageBox]::Show($f, 'Escolha a pasta do programa.', $titulo) | Out-Null; return }
  if ($o.Pasta -match 'OneDrive|Dropbox|Google Drive|iCloud' -and [Windows.Forms.MessageBox]::Show($f, 'Essa pasta é sincronizada com a nuvem. O ideal é uma pasta local. Instalar mesmo assim?', $titulo, 'YesNo', 'Warning') -ne 'Yes') { return }
  if ($cDados.Checked) {
    $d = $dados.Text.Trim()
    if (-not $d -or -not (Test-Path $d) -or @(Get-ChildItem $d -Filter *.db -ErrorAction SilentlyContinue).Count -eq 0) {
      [Windows.Forms.MessageBox]::Show($f, 'Essa pasta não tem uma cópia de dados do Checkout. Escolha a pasta checkout-dados-... que veio do outro PC.', $titulo, 'OK', 'Warning') | Out-Null; return
    }
    $o.Dados = $d
    if (Tem-Dados) {
      $r = [Windows.Forms.MessageBox]::Show($f, "Este PC já tem dados do Checkout.`n`nTrocar pelos dados do outro PC? Os atuais ficam guardados numa pasta ao lado, não são apagados.", $titulo, 'YesNoCancel', 'Question')
      if ($r -eq 'Cancel') { return }; if ($r -eq 'No') { $o.Dados = $null } else { $o.Substituir = $true }
    }
  }
  if ((Rodando-Em $o.Pasta).Count -gt 0 -and [Windows.Forms.MessageBox]::Show($f, 'O Checkout está aberto a partir dessa pasta. Ele será fechado para atualizar. Continuar?', $titulo, 'OKCancel', 'Question') -ne 'OK') { return }

  foreach ($c in $f.Controls) { if ($c -ne $barra -and $c -ne $status -and $c -ne $topo) { $c.Enabled = $false } }
  $f.Cursor = 'WaitCursor'
  try {
    Instalar $o { param($p, $m) $barra.Value = [Math]::Min(100, $p); $status.Text = $m; [Windows.Forms.Application]::DoEvents() }
    $fim = 'O Checkout foi instalado.'
    if (-not $o.Dados -and -not (Tem-Dados)) { $fim += "`n`nComeçou sem dados, com os logins padrão. Troque as senhas em Configurações > Usuários." }
    if ($o.InicioAutomatico) { $fim += "`n`nO servidor vai ligar sozinho quando o Windows iniciar." }
    $f.Cursor = 'Default'
    [Windows.Forms.MessageBox]::Show($f, $fim, $titulo, 'OK', 'Information') | Out-Null
    $f.Close()
  } catch {
    $f.Cursor = 'Default'
    $status.ForeColor = 'Firebrick'; $status.Text = 'Não terminou: ' + $_.Exception.Message
    [Windows.Forms.MessageBox]::Show($f, "A instalação não terminou:`n`n$($_.Exception.Message)", $titulo, 'OK', 'Error') | Out-Null
    foreach ($c in $f.Controls) { $c.Enabled = $true }; $dados.Enabled = $bDados.Enabled = $cDados.Checked
  }
})
[void]$f.ShowDialog()
