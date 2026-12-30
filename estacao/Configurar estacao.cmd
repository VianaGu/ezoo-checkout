@echo off
rem Configura este PC como estacao do Checkout (atalho + QZ Tray). Precisa do configurar-estacao.ps1 na mesma pasta.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0configurar-estacao.ps1" %*
