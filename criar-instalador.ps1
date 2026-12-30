# Gera dist\Checkout-Instalador-<versao>.zip com o programa, as dependencias e o Node.js.
# No outro PC: descompactar e dar dois cliques em "Instalar Checkout". Nao leva dados, senhas nem tokens
# (esses saem com exportar-dados.ps1).
#   powershell -ExecutionPolicy Bypass -File criar-instalador.ps1
# Por que nao .exe: o Controle Inteligente de Aplicativos do Windows 11 bloqueia .exe sem assinatura digital paga.
# O instalador roda no PowerShell, que e assinado pela Microsoft.
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$dist = Join-Path $root 'dist'
$node = (Get-Command node -ErrorAction Stop).Source
$nodeMajor = [int]((node -v) -replace '^v(\d+)\..*$', '$1')
if ($nodeMajor -lt 24) { throw 'O Node.js deste PC precisa ser 24 ou mais (ele vai junto no instalador).' }
$versao = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version

$stage = Join-Path $env:TEMP ('checkout-instalador-' + [guid]::NewGuid().ToString('N'))
$app = Join-Path $stage 'app'
$pacote = Join-Path $stage 'pacote'
New-Item -ItemType Directory -Force $app, (Join-Path $pacote 'instalador'), $dist | Out-Null
Write-Host 'Montando o programa...'
$fora = @('dist', 'data', '.env', 'estacao-servidor.txt', 'instalador')
Get-ChildItem -LiteralPath $root -Force | Where-Object { ($fora -notcontains $_.Name) -and ($_.Name -notlike '.env.*' -or $_.Name -eq '.env.example') } | ForEach-Object {
  Copy-Item -LiteralPath $_.FullName -Destination $app -Recurse -Force
}
$proibidos = @('.har', '.db', '.db-wal', '.db-shm', '.pfx', '.p12')
Get-ChildItem -LiteralPath $app -Recurse -Force -File | Where-Object { $proibidos -contains $_.Extension.ToLower() } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force }
New-Item -ItemType Directory -Force (Join-Path $app 'runtime') | Out-Null
Copy-Item -LiteralPath $node -Destination (Join-Path $app 'runtime\node.exe')
Write-Host "Node.js $(node -v) incluido."

Write-Host 'Compactando o programa...'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($app, (Join-Path $pacote 'instalador\payload.zip'), [System.IO.Compression.CompressionLevel]::Optimal, $false)
Copy-Item (Join-Path $root 'instalador\setup.ps1') (Join-Path $pacote 'instalador\setup.ps1')
Copy-Item (Join-Path $root 'public\icon.ico') (Join-Path $pacote 'instalador\icon.ico')
# Para os outros PCs (estacoes): levar esta pasta e dar dois cliques em "Configurar estacao"
Copy-Item (Join-Path $root 'estacao') (Join-Path $pacote 'Para as estacoes') -Recurse

$cmd = "@echo off`r`nrem Abre a janela de instalacao do Checkout.`r`nstart `"`" powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -WindowStyle Hidden -File `"%~dp0instalador\setup.ps1`"`r`n"
[IO.File]::WriteAllText((Join-Path $pacote 'Instalar Checkout.cmd'), $cmd, [Text.Encoding]::ASCII)
$leia = @"
CHECKOUT - COMO INSTALAR

1. Descompacte este arquivo inteiro (botao direito > Extrair tudo).
2. Abra a pasta e de dois cliques em "Instalar Checkout".
3. Na janela, clique em Instalar. Pronto: o atalho "Checkout" aparece na Area de Trabalho.

Nao precisa instalar Node.js nem mais nada: ja vem tudo junto.

Para trazer os dados de outro PC, marque "Trazer os dados de outro PC" e escolha a pasta
checkout-dados-... que voce gerou no PC antigo (exportar-dados.ps1).

SERVIDOR (este PC, o que guarda o banco): depois de instalar, abra no Menu Iniciar
"Checkout - Configurar servidor" (ou de dois cliques em "Configurar servidor" na pasta do
programa, padrao %LOCALAPPDATA%\Programs\Checkout). Ele libera o Firewall para todas as
redes, cria o certificado do QZ Tray, liga o inicio automatico e mostra os enderecos das estacoes.

OUTROS PCs (estacoes, que so abrem a tela): nao instale o Checkout neles. Copie a pasta
"Para as estacoes" e de dois cliques em "Configurar estacao" (cria o atalho e, se tiver
impressora, instala o QZ Tray). Ou, na estacao, abra no navegador:
http://IP-DO-SERVIDOR:3000/api/estacao/configurar-estacao.cmd
Ele testa as redes e pergunta qual usar: rede local, Tailscale ou Hamachi. Para trocar, rode de novo.

Se o Windows perguntar sobre o Firewall na primeira vez: clique Permitir se outros PCs
(estacoes) vao usar este servidor; senao, pode cancelar.

Se baixou este arquivo da internet ou e-mail e o Windows nao deixar abrir:
antes de descompactar, clique com o botao direito no .zip > Propriedades > marque "Desbloquear" > OK.

Para remover: Configuracoes do Windows > Aplicativos > Aplicativos instalados > Checkout > Desinstalar.
Os dados (pedidos, usuarios, tokens) ficam guardados, a nao ser que voce escolha apagar.
"@
[IO.File]::WriteAllText((Join-Path $pacote 'LEIA-ME.txt'), ($leia -replace "`r?`n", "`r`n"), [Text.Encoding]::ASCII)

$zip = Join-Path $dist "Checkout-Instalador-$versao.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($pacote, $zip, [System.IO.Compression.CompressionLevel]::NoCompression, $false)
Remove-Item -LiteralPath $stage -Recurse -Force
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host "Instalador: $zip ($mb MB)" -ForegroundColor Green
